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
COMMON = struct.Struct('!HHI')
USB_DEVICE = struct.Struct('!256s32sIIIHHHBBBBBB')
VERSION, IMPORT_REQUEST, IMPORT_REPLY = 0x0111, 0x8003, 0x0003
ST_NA, ST_NODEV = 1, 4
HOST_AVAILABLE = 1
VHCI_FREE, VHCI_PENDING, VHCI_USED = 4, 5, 6
SPEEDS = {'1.5': 1, '12': 2, '480': 3, '53.3-480': 4, '5000': 5, '10000': 6, '20000': 6}
LIMIT = 4096
exports = set()
imports = {}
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
    for slot, (peer, _, _, devid) in list(imports.items()):
        row = table.get(slot)
        if not row or (row[1] != VHCI_PENDING and (
            row[1] != VHCI_USED or (row[3], row[4]) != (devid, peer.fileno())
        )):
            peer.close()
            del imports[slot]
    return table


def list_ports():
    with state_lock:
        import_slots()
        return ''.join(f'Port {slot:02d}: <Port in Use>\n    -> usbip://127.0.0.1:{port}/{busid}\n'
                       for slot, (_, port, busid, _) in sorted(imports.items()))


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


def attach(port, busid):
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
            for slot, row in sorted(import_slots().items()):
                if slot in imports or not 0 <= slot <= 255 or row[:2] != ('ss' if speed >= 5 else 'hs', VHCI_FREE):
                    continue
                try:
                    write_text(vhci_attr('attach'), f'{slot} {peer.fileno()} {devid} {speed}')
                except OSError as error:
                    if error.errno == errno.EBUSY:
                        continue  # Another local importer won this slot.
                    raise
                imports[slot] = (peer, port, busid, devid)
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


def detach(slot):
    with state_lock:
        row = import_slots().get(slot)
        record = imports.pop(slot, None)
        if record is None:
            return  # Never detach imports made outside this helper.
        peer, _, _, _ = record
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


def bind_device(device, busid, identity):
    """Return ownership only when this request changed the device binding."""
    driver = device_driver(device)
    if driver == 'usbip-host':
        return False
    if busid in read_text(host_attr('match_busid')).split():
        raise RuntimeError('该 USB 设备已有外部共享匹配项')
    write_text(host_attr('match_busid'), 'add ' + busid)
    unbound = False
    try:
        if device_identity(device) != identity or device_driver(device) != driver:
            raise RuntimeError('USB 设备已经更换或绑定状态已变化')
        if driver:
            write_text(os.path.join(device, 'driver', 'unbind'), busid)
            unbound = True
        write_text(host_attr('bind'), busid)
        return True
    except Exception:
        if device_identity(device) == identity:
            write_text(host_attr('match_busid'), 'del ' + busid)
            if unbound and not device_driver(device):
                write_text(path('bus', 'usb', 'drivers_probe'), busid)
        raise


def unbind_owned(device, busid, identity):
    if device_identity(device) == identity and device_driver(device) == 'usbip-host':
        write_text(host_attr('unbind'), busid)
        write_text(host_attr('match_busid'), 'del ' + busid)
        write_text(host_attr('rebind'), busid)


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


def export(connection, busid, mode):
    with state_lock:
        if busid in exports:
            send_json(connection, answer(1, err='该 USB 设备已有导出租约'))
            return
        exports.add(busid)
    owned = False
    replied = False
    try:
        device = device_path(busid)
        try:
            identity = device_identity(device)
            if not exportable(device) or (mode == 'shared' and device_driver(device) != 'usbip-host'):
                raise RuntimeError('该 USB 设备不可导出，或未由管理员共享')
        except (OSError, RuntimeError, ValueError) as error:
            send_json(connection, answer(1, err=str(error)[:LIMIT]))
            return
        send_json(connection, answer())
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
                if device_identity(device) != identity:
                    raise RuntimeError('USB 设备已经更换')
                owned = bind_device(device, busid, identity)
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
        try:
            if owned:
                unbind_owned(device, busid, identity)
        except OSError as error:
            print(f"USB/IP export cleanup {busid}: {error}", file=sys.stderr)
        finally:
            with state_lock:
                exports.remove(busid)


def command(argv):
    if argv == ['cloudwork-status']:
        return answer(out=json.dumps({'helper': True, 'builtin': True, 'modules': {
            'vhci': module_ready('vhci'), 'usbipHost': module_ready('host'),
        }}))
    if argv == ['list', '--local']:
        return answer(out=list_devices())
    if argv == ['port']:
        return answer(out=list_ports())
    if len(argv) == 3 and argv[0] == 'detach' and argv[1] in ('--port', '-p') and number(argv[2], 0, 255):
        detach(int(argv[2]))
        return answer()
    if (len(argv) == 7 and argv[0] == '--tcp-port' and argv[2:6] == ['attach', '-r', '127.0.0.1', '-b']
            and number(argv[1], 1024, 65535) and busid_ok(argv[6])):
        return answer(out=attach(int(argv[1]), argv[6]))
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
            if len(argv) == 3 and argv[0] == 'export' and busid_ok(argv[1]) and argv[2] in ('bind', 'shared'):
                export(connection, argv[1], argv[2])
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
