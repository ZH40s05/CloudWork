#!/usr/bin/env python3
"""Socket-activated Linux endpoint using kernel USB/IP and the 1.1.1 wire protocol."""
import errno
import glob
import grp
import json
import os
import re
import selectors
import signal
import socket
import struct
import subprocess
import sys
import threading
import time

SYS = os.environ.get('CLOUDWORK_SYSFS', '/sys')
MODPROBE = os.environ.get('CLOUDWORK_MODPROBE', '/sbin/modprobe')
BUSID = re.compile(r'[0-9]+-[0-9]+(?:[.][0-9]+)*')
LEASE = re.compile(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}')
COMMON = struct.Struct('!HHI')
USB_DEVICE = struct.Struct('!256s32sIIIHHHBBBBBB')
VERSION, IMPORT_REQUEST, IMPORT_REPLY = 0x0111, 0x8003, 0x0003
ST_NA, ST_NODEV = 1, 4
HOST_AVAILABLE = 1
VHCI_FREE, VHCI_PENDING, VHCI_USED = 4, 5, 6
SPEEDS = {'1.5': 1, '12': 2, '480': 3, '53.3-480': 4, '5000': 5, '10000': 6, '20000': 6}
LIMIT = 4096
exports = {}  # busid -> active lease UUID (None for legacy callers)
imports = {}
import_results = {}
cleanup_results = {}
state_lock = threading.Lock()
stopping = threading.Event()


def path(*parts):
    return os.path.join(SYS, *parts)


def busid_ok(busid):
    return len(busid) <= 31 and BUSID.fullmatch(busid) is not None


def field(busid):
    return busid.encode('ascii').ljust(32, bytes(1))


def number(text, low, high):
    return text.isascii() and text.isdecimal() and str(int(text)) == text and low <= int(text) <= high


def answer(code=0, out='', err=''):
    return {'code': code, 'out': out, 'err': err}


def read_text(filename):
    with open(filename, encoding='ascii') as stream:
        return stream.read().strip()


def write_text(filename, text):
    with open(filename, 'w', encoding='ascii') as stream:
        stream.write(str(text))


def device_path(busid):
    return path('bus', 'usb', 'devices', busid)


def device_identity(device):
    info = os.stat(device)
    return info.st_dev, info.st_ino, read_text(os.path.join(device, 'devnum'))


def device_driver(device):
    try:
        return os.path.basename(os.readlink(os.path.join(device, 'driver')))
    except FileNotFoundError:
        return ''


def exportable(device):
    return read_text(os.path.join(device, 'bDeviceClass')).lower() != '09' and not any(
        part.startswith('vhci_hcd.') for part in os.path.realpath(device).split(os.sep)
    )


def host_attr(attr):
    return path('bus', 'usb', 'drivers', 'usbip-host', attr)


def vhci_attr(attr):
    return path('devices', 'platform', 'vhci_hcd.0', attr)


def module_ready(kind):
    return os.path.exists(vhci_attr('attach') if kind == 'vhci' else host_attr('match_busid'))


def ensure_module(kind):
    if module_ready(kind):
        return
    module = 'vhci-hcd' if kind == 'vhci' else 'usbip-host'
    done = subprocess.run([MODPROBE, module], stdin=subprocess.DEVNULL, capture_output=True,
                          text=True, errors='replace', timeout=8)
    if done.returncode or not module_ready(kind):
        raise RuntimeError(f'本机内核没有可用的 {module} 接口：{done.stderr.strip()[:512]}')


def list_devices():
    rows = []
    for busid in sorted(os.listdir(path('bus', 'usb', 'devices'))):
        if not busid_ok(busid):
            continue
        device = device_path(busid)
        try:
            if not exportable(device):
                continue
            vid, pid = (read_text(os.path.join(device, attr)).lower() for attr in ('idVendor', 'idProduct'))
        except FileNotFoundError:  # Unplugged during enumeration.
            continue
        if re.fullmatch(r'[0-9a-f]{4}:[0-9a-f]{4}', vid + ':' + pid):
            rows.append(f'- busid {busid} ({vid}:{pid})\n')
    return ''.join(rows)


def vhci_rows():
    for status in sorted(glob.glob(vhci_attr('status*'))):
        if not re.fullmatch(r'status(?:[.][0-9]+)?', os.path.basename(status)):
            continue
        for row in read_text(status).splitlines():
            fields = row.split()
            if len(fields) != 7 or fields[0] not in ('hs', 'ss'):
                continue
            hub, port, state, speed, devid, sockfd, local = fields
            yield int(port), (hub, int(state), int(speed), int(devid, 16), int(sockfd), local)


def import_slots():
    # The sysfs record is authoritative; never retain or detach a recycled port.
    table = dict(vhci_rows())
    for slot, (peer, port, busid, devid, owner) in list(imports.items()):
        row = table.get(slot)
        if not row:
            raise RuntimeError('缺少 VHCI 端口状态，无法确认导入资源归还')
        if (row[1] != VHCI_PENDING and (
            row[1] != VHCI_USED or (row[3], row[4]) != (devid, peer.fileno())
        )):
            peer.close()
            del imports[slot]
            finish_import(owner, port, busid)
    return table


def list_ports():
    with state_lock:
        import_slots()
        return ''.join(f'Port {slot:02d}: <Port in Use>\n    -> usbip://127.0.0.1:{port}/{busid}\n'
                       for slot, (_, port, busid, _, _) in sorted(imports.items()))


def recv_exact(peer, size):
    result = bytearray()
    deadline = time.monotonic() + 8
    while len(result) < size:
        peer.settimeout(max(0.001, deadline - time.monotonic()))
        data = peer.recv(size - len(result))
        if not data:
            raise EOFError('不完整的 USB/IP 握手')
        result.extend(data)
    return bytes(result)


def attach(port, busid, lease_id=None):
    ensure_module('vhci')
    peer = socket.create_connection(('127.0.0.1', port), timeout=8)
    handed_off = False
    try:
        peer.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        peer.sendall(COMMON.pack(VERSION, IMPORT_REQUEST, 0) + field(busid))
        if COMMON.unpack(recv_exact(peer, COMMON.size)) != (VERSION, IMPORT_REPLY, 0):
            raise RuntimeError('USB/IP 导入握手被拒绝')
        _, remote, busnum, devnum, speed, *_ = USB_DEVICE.unpack(recv_exact(peer, USB_DEVICE.size))
        if remote != field(busid) or not (1 <= busnum <= 65535 and 1 <= devnum <= 65535 and 1 <= speed <= 6):
            raise ValueError('USB/IP 导入描述与请求不符')
        devid = busnum << 16 | devnum
        peer.setblocking(True)
        with state_lock:
            if lease_id and (lease_id in import_results or any(x[4] == lease_id for x in imports.values())):
                raise RuntimeError('重复导入租约')
            for slot, row in sorted(import_slots().items()):
                if slot in imports or not 0 <= slot <= 255 or row[:2] != ('ss' if speed >= 5 else 'hs', VHCI_FREE):
                    continue
                try:
                    write_text(vhci_attr('attach'), f'{slot} {peer.fileno()} {devid} {speed}')
                except OSError as error:
                    if error.errno == errno.EBUSY:
                        continue  # Another local importer won this slot.
                    raise
                imports[slot] = (peer, port, busid, devid, lease_id)
                handed_off = True
                return str(slot)
        raise RuntimeError('没有匹配 USB 速率的空闲 VHCI 端口')
    finally:
        if not handed_off:
            peer.close()


def shutdown(peer):
    try:
        peer.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass


def finish_import(lease_id, port, busid):
    if lease_id:
        import_results[lease_id] = (port, busid)
        while len(import_results) > 256:
            import_results.pop(next(iter(import_results)))


def release_import(lease_id, port, busid):
    # Only the helper can prove it still owns this exact socket under the lock.
    with state_lock:
        table = import_slots()
        if import_results.get(lease_id) == (port, busid):
            return answer()
        for slot, (peer, saved_port, saved_busid, _, owner) in imports.items():
            if (owner, saved_port, saved_busid) != (lease_id, port, busid):
                continue
            if table[slot][1] == VHCI_USED:
                write_text(vhci_attr('detach'), slot)
            shutdown(peer)
            peer.close()
            del imports[slot]
            finish_import(owner, port, busid)
            return answer()
        return answer(1, err='未找到原导入租约的所有权记录，未按槽号摘除')


def detach(slot):
    with state_lock:
        row = import_slots().get(slot)
        if slot in imports and imports[slot][4]:
            raise RuntimeError('此端口只能通过原租约释放')
        record = imports.pop(slot, None)
        if record is None:
            return  # Never detach imports made outside this helper.
        peer, _, _, _, _ = record
        try:
            if row[1] == VHCI_USED:  # fd and devid were verified by import_slots().
                write_text(vhci_attr('detach'), slot)
        finally:
            # Pending ports expose no identity yet. Shut down only our exact socket.
            shutdown(peer)
            peer.close()


def pack_device(device, busid):
    def value(name, base=10, optional=False):
        try:
            raw = read_text(os.path.join(device, name))
        except FileNotFoundError:
            if optional:
                return 0
            raise
        return 0 if optional and raw == '' else int(raw, base)
    speed = SPEEDS.get(read_text(os.path.join(device, 'speed')))
    if speed is None:
        raise ValueError('不支持的 USB 设备速率')
    return USB_DEVICE.pack(
        os.fsencode(os.path.realpath(device))[:255], field(busid),
        value('busnum'), value('devnum'), speed, value('idVendor', 16), value('idProduct', 16),
        value('bcdDevice', 16), value('bDeviceClass', 16), value('bDeviceSubClass', 16),
        value('bDeviceProtocol', 16), value('bConfigurationValue', optional=True),
        value('bNumConfigurations'), value('bNumInterfaces', optional=True),
    )


def check_identity(device, identity):
    if device_identity(device) != identity:
        raise RuntimeError('USB 设备已经更换，未操作替换设备')


def bind_device(device, busid, identity, driver):
    """Return ownership only when this request changed the device binding."""
    if driver == 'usbip-host':
        return False
    if busid in read_text(host_attr('match_busid')).split():
        raise RuntimeError('该 USB 设备已有外部共享匹配项')
    check_identity(device, identity)
    write_text(host_attr('match_busid'), 'add ' + busid)
    unbound = False
    try:
        check_identity(device, identity)
        if device_driver(device) != driver:
            raise RuntimeError('USB 设备绑定状态已变化')
        if driver:
            write_text(os.path.join(device, 'driver', 'unbind'), busid)
            unbound = True
        check_identity(device, identity)
        if device_driver(device):
            raise RuntimeError('USB 设备已被其他驱动接管')
        write_text(host_attr('bind'), busid)
        return True
    except Exception as failure:
        try:
            check_identity(device, identity)
            write_text(host_attr('match_busid'), 'del ' + busid)
            if unbound and not device_driver(device):
                check_identity(device, identity)
                write_text(path('bus', 'usb', 'drivers_probe'), busid)
        except (OSError, RuntimeError, ValueError) as rollback:
            raise RuntimeError(f'{failure}；恢复失败：{rollback}') from failure
        raise


def finish_export(device, busid, identity, original, owned, replied):
    # Never unbind a pre-shared device. After stopping the bridge, usbip-host
    # processes socket teardown asynchronously; wait briefly for its idle state.
    check_identity(device, identity)
    if replied or owned:
        deadline = time.monotonic() + 2
        while True:
            check_identity(device, identity)
            if device_driver(device) != 'usbip-host':
                raise RuntimeError('USB/IP 设备绑定已变化，未执行解绑')
            if int(read_text(os.path.join(device, 'usbip_status'))) == HOST_AVAILABLE:
                break
            if time.monotonic() >= deadline:
                raise RuntimeError('USB/IP 设备仍在使用，未确认归还')
            time.sleep(0.05)
    if owned:
        check_identity(device, identity)
        write_text(host_attr('unbind'), busid)
        check_identity(device, identity)
        write_text(host_attr('match_busid'), 'del ' + busid)
        check_identity(device, identity)
        if original:
            if device_driver(device):
                raise RuntimeError('USB 设备已被其他驱动接管，未重新绑定')
            write_text(host_attr('rebind'), busid)
    check_identity(device, identity)
    if device_driver(device) != original:
        raise RuntimeError('USB 原驱动未恢复')
    return 'restored' if owned else 'not_owned' if replied else 'untouched'


def bridge(left, right):
    # One buffer per destination; bounded backpressure and prompt EOF teardown.
    links = (left, right)
    buffers = [bytearray(), bytearray()]
    with selectors.DefaultSelector() as select:
        for sock in links:
            sock.setblocking(False)
            select.register(sock, selectors.EVENT_READ)
        while not stopping.is_set():
            for i, sock in enumerate(links):
                events = (selectors.EVENT_READ if len(buffers[1 - i]) < 65536 else 0)
                events |= selectors.EVENT_WRITE if buffers[i] else 0
                # When reading is paused, that direction can be re-enabled by writes to the other socket.
                registered = sock in select.get_map()
                if events and registered:
                    select.modify(sock, events, i)
                elif events:
                    select.register(sock, events, i)
                elif registered:
                    select.unregister(sock)
            for key, events in select.select(timeout=1):
                sock, i = key.fileobj, key.data
                try:
                    if events & selectors.EVENT_READ:
                        data = sock.recv(65536 - len(buffers[1 - i]))
                        if not data:
                            return
                        buffers[1 - i].extend(data)
                    if events & selectors.EVENT_WRITE:
                        del buffers[i][:sock.send(buffers[i])]
                except BlockingIOError:
                    continue


def send_json(connection, result):
    connection.sendall(json.dumps(result, ensure_ascii=False, separators=(',', ':')).encode() + b'\n')


def export(connection, busid, mode, lease_id=None):
    key = (busid, lease_id)
    with state_lock:
        duplicate = lease_id is not None and (lease_id in exports.values() or
                                               any(k[1] == lease_id for k in cleanup_results))
        busy = busid in exports or duplicate
        if not busy:
            exports[busid] = lease_id
            # A legacy request has no generation; never let it see a stale receipt.
            cleanup_results.pop((busid, None), None)
    if busy:
        send_json(connection, answer(1, err='该 USB 设备已有导出租约或租约标识重复'))
        return
    owned = replied = False
    identity = original = None
    bind_error = None
    try:
        device = device_path(busid)
        try:
            identity = device_identity(device)
            if not exportable(device) or (mode == 'shared' and device_driver(device) != 'usbip-host'):
                raise RuntimeError('该 USB 设备不可导出，或未由管理员共享')
        except (OSError, RuntimeError, ValueError) as error:
            send_json(connection, answer(1, err=str(error)[:LIMIT]))
            return
        send_json(connection, answer(out='lease:' + lease_id if lease_id else ''))
        try:
            request = COMMON.unpack(recv_exact(connection, COMMON.size))
            remote_busid = recv_exact(connection, 32)
            if request != (VERSION, IMPORT_REQUEST, 0) or remote_busid != field(busid):
                connection.sendall(COMMON.pack(VERSION, IMPORT_REPLY, ST_NODEV))
                return
            if stopping.is_set() or device_identity(device) != identity:
                raise RuntimeError('USB 设备已经更换或助手已停止')
            if mode == 'bind':
                ensure_module('host')
            check_identity(device, identity)
            original = device_driver(device)
            if mode == 'bind':
                try:
                    owned = bind_device(device, busid, identity, original)
                except (OSError, RuntimeError, ValueError) as error:
                    bind_error = str(error)
                    raise
            if device_driver(device) != 'usbip-host' or int(read_text(os.path.join(device, 'usbip_status'))) != HOST_AVAILABLE:
                raise RuntimeError('该 USB 设备未就绪或正在使用')
            descriptor = pack_device(device, busid)
            # The kernel can consume an established SOCK_STREAM fd. A private Unix
            # socketpair avoids opening even a loopback listening port for export.
            kernel_end, bridge_end = socket.socketpair()
            with kernel_end, bridge_end:
                if device_identity(device) != identity:
                    raise RuntimeError('USB 设备已经更换')
                write_text(os.path.join(device, 'usbip_sockfd'), kernel_end.fileno())
                kernel_end.close()  # usbip-host now owns the kernel reference.
                replied = True
                connection.sendall(COMMON.pack(VERSION, IMPORT_REPLY, 0) + descriptor)
                try:
                    bridge(connection, bridge_end)
                finally:
                    shutdown(bridge_end)
            return
        except (OSError, EOFError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
            print(f"USB/IP export {busid}: {error}", file=sys.stderr)
            # After the success PDU, failures merely close the data stream.
            if replied:
                return
            try:
                connection.sendall(COMMON.pack(VERSION, IMPORT_REPLY, ST_NA))
            except OSError:
                pass
    finally:
        cleanup_result = answer(1, err='USB/IP 清理结果未知')
        try:
            if identity is not None and original is None:
                check_identity(device, identity)
            if bind_error is not None:
                raise RuntimeError('绑定中断，需核对恢复状态：' + bind_error)
            state = 'untouched' if original is None else finish_export(
                device, busid, identity, original, owned, replied)
            cleanup_result = answer(out=json.dumps({'busid': busid, 'leaseId': lease_id,
                                                    'cleaned': True, 'state': state}))
        except (OSError, RuntimeError, ValueError) as error:
            print(f'USB/IP export cleanup {busid}: {error}', file=sys.stderr)
            cleanup_result = answer(1, err=f'USB/IP 原设备归还失败：{str(error)[:LIMIT]}')
        finally:
            with state_lock:
                del exports[busid]
                cleanup_results[key] = cleanup_result
                while len(cleanup_results) > 256:
                    cleanup_results.pop(next(iter(cleanup_results)))


def command(argv):
    if argv == ['cloudwork-status']:
        return answer(out=json.dumps({'helper': True, 'builtin': True, 'cleanupV': 2, 'modules': {
            'vhci': module_ready('vhci'), 'usbipHost': module_ready('host'),
        }}))
    if argv == ['list', '--local']:
        return answer(out=list_devices())
    if len(argv) in (2, 3) and argv[0] == 'cleanup-result' and busid_ok(argv[1]):
        with state_lock:
            missing = answer(64, err='没有匹配的 USB/IP 清理结果，请核实设备状态')
            if len(argv) == 2:
                return cleanup_results.pop((argv[1], None), missing)
            if LEASE.fullmatch(argv[2]):
                if exports.get(argv[1]) == argv[2]:
                    return answer(1, err='USB/IP 导出尚未完成清理')
                # Read-only and idempotent, including failures and lost replies.
                return cleanup_results.get((argv[1], argv[2]), missing)
    if argv == ['port']:
        return answer(out=list_ports())
    if len(argv) == 3 and argv[0] == 'detach' and argv[1] in ('--port', '-p') and number(argv[2], 0, 255):
        detach(int(argv[2]))
        return answer()
    if (len(argv) == 4 and argv[0] == 'release-import' and LEASE.fullmatch(argv[1])
            and number(argv[2], 1024, 65535) and busid_ok(argv[3])):
        return release_import(argv[1], int(argv[2]), argv[3])
    if (len(argv) in (7, 8) and argv[0] == '--tcp-port' and argv[2:6] == ['attach', '-r', '127.0.0.1', '-b']
            and number(argv[1], 1024, 65535) and busid_ok(argv[6])
            and (len(argv) == 7 or LEASE.fullmatch(argv[7]))):
        port, busid = int(argv[1]), argv[6]
        owner = argv[7] if len(argv) == 8 else None
        try:
            return answer(out=attach(port, busid, owner))
        except (OSError, EOFError, RuntimeError, ValueError, subprocess.SubprocessError):
            # Failed before handoff: leave proof that there is no import to detach.
            with state_lock:
                if owner and owner not in import_results and not any(r[4] == owner for r in imports.values()):
                    finish_import(owner, port, busid)
            raise
    return answer(64, err='USB/IP 助手拒绝该命令')


def read_request(connection):
    # Buffered line readers can steal part of the following raw import handshake.
    data = bytearray()
    deadline = time.monotonic() + 5
    while len(data) < LIMIT:
        connection.settimeout(max(0.001, deadline - time.monotonic()))
        chunk = connection.recv(LIMIT - len(data), socket.MSG_PEEK)
        if not chunk:
            break
        newline = chunk.find(b'\n')
        data.extend(connection.recv(len(chunk) if newline < 0 else newline + 1))
        if data.endswith(b'\n'):
            request = json.loads(data)
            argv = request.get('argv') if isinstance(request, dict) else None
            if isinstance(argv, list) and all(isinstance(arg, str) and len(arg) <= 64 for arg in argv):
                return argv
            break
    raise ValueError('无效的 USB/IP 助手请求')


def serve_client(connection, capacity, workers):
    try:
        with connection:
            try:
                argv = read_request(connection)
            except (OSError, ValueError):
                send_json(connection, answer(64, err='USB/IP 助手无法处理请求'))
                return
            if (len(argv) in (3, 4) and argv[0] == 'export' and busid_ok(argv[1])
                    and argv[2] in ('bind', 'shared') and (len(argv) == 3 or LEASE.fullmatch(argv[3]))):
                export(connection, *argv[1:])
                return
            try:
                result = command(argv)
            except (OSError, EOFError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
                result = answer(1, err=str(error)[:LIMIT])
            send_json(connection, result)
    except OSError:
        pass  # A disconnected client must not stop the activated service.
    finally:
        with workers[0]:
            workers[1].pop(connection, None)
        capacity.release()


def serve(listener):
    listener.settimeout(0.5)
    capacity = threading.BoundedSemaphore(64)
    workers = (threading.Lock(), {})
    try:
        while not stopping.is_set():
            try:
                connection, _ = listener.accept()
            except socket.timeout:
                continue
            if not capacity.acquire(blocking=False):
                connection.close()
                continue
            worker = threading.Thread(target=serve_client, args=(connection, capacity, workers), daemon=True)
            with workers[0]:
                workers[1][connection] = worker
            worker.start()
    finally:
        with workers[0]:
            active = list(workers[1].items())
        for connection, _ in active:
            shutdown(connection)
        for _, worker in active:
            worker.join()
        with state_lock:
            for peer, *_ in imports.values():
                shutdown(peer)
                peer.close()


def main():
    if len(sys.argv) == 2 and sys.argv[1] == '--activated':
        if os.environ.get('LISTEN_FDS') != '1' or os.environ.get('LISTEN_PID') != str(os.getpid()):
            raise SystemExit('需要 systemd 套接字激活')
        listener = socket.socket(fileno=3)
        if listener.family != socket.AF_UNIX or listener.type != socket.SOCK_STREAM:
            raise SystemExit('USB/IP 助手仅支持 Unix 流套接字')
    elif len(sys.argv) == 3:
        sock_path, group = sys.argv[1:]
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        mode = os.umask(0o077)
        try:
            listener.bind(sock_path)
        finally:
            os.umask(mode)
        if os.geteuid() == 0:
            os.chown(sock_path, 0, grp.getgrnam(group).gr_gid)
            os.chmod(sock_path, 0o660)
        listener.listen(8)
    else:
        raise SystemExit('用法: --activated | <套接字路径> <用户组>')
    signal.signal(signal.SIGTERM, lambda *_: stopping.set())
    signal.signal(signal.SIGINT, lambda *_: stopping.set())
    with listener:
        serve(listener)


if __name__ == '__main__':
    main()
