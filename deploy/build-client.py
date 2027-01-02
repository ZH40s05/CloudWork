"""Build from two verified upstream archives, with npm and NSIS 3."""
import hashlib, json, os, re, shutil, subprocess, sys, tempfile, zipfile
from pathlib import Path
from runtime_deps import install_runtime
from windows_usb import stage_usbip
from windows_ui import check_ui

root = Path(__file__).resolve().parents[1]
version = json.loads((root/'package.json').read_text())['version']
candidate = os.environ.get('CW_CLIENT_CANDIDATE')
if candidate and not re.fullmatch(r'[a-z0-9][a-z0-9-]{0,39}', candidate):
    raise ValueError('Invalid candidate label')
dev = os.environ.get('CW_CLIENT_DEV', '0')
if dev not in ('0', '1') or (dev == '1' and not candidate):
    raise ValueError('Dev builds require CW_CLIENT_DEV=1 and a unique candidate label')
dev = dev == '1'
exe = 'CloudWorkDev.exe' if dev else 'CloudWork.exe'
product = 'CloudWork-Dev' if dev else 'CloudWork'
folder = root/'dist'/'candidates'/candidate if candidate else root/'dist'
suffix = f'-{candidate}' if candidate else ''
out = folder/f'{product}-Client-{version}{suffix}-win-x64.exe'
out.parent.mkdir(parents=True, exist_ok=True)
if candidate and (out.exists() or out.with_suffix('.exe.sha256').exists()):
    raise FileExistsError(out)
modules = ('clients/windows/CloudWork.cmd clients/windows/tray.mjs clients/windows/desktop-check.mjs '
           'packages/protocol/browser.mjs packages/browser-bridge/index.mjs packages/browser-bridge/install.mjs '
           'packages/browser-bridge/native.mjs packages/browser-extension/manifest.json '
           'packages/browser-extension/channel.js packages/browser-extension/page.js packages/browser-extension/worker.js '
           'clients/windows/desktop-capture.mjs clients/windows/usb-maintenance.mjs '
           'packages/protocol/usb-windows-names.mjs '
           'packages/protocol/traffic-scheduler.mjs '
           'packages/client-core/device.mjs packages/client-core/server-trust.mjs packages/client-core/tasks.mjs '
           'packages/monitor/monitor.mjs packages/monitor/monitor.ps1 '
           'packages/client-core/preview.mjs packages/protocol/preview.mjs '
           'packages/protocol/device-channel.mjs packages/protocol/update-transfer.mjs '
           'packages/protocol/file-store.mjs packages/protocol/file-transfer.mjs packages/client-core/files.mjs '
            'packages/protocol/policy.mjs packages/protocol/ssh.mjs packages/client-core/ssh.mjs packages/protocol/usb.mjs packages/protocol/usb-endpoint.mjs packages/protocol/discovery.mjs packages/client-core/discovery.mjs packages/update.mjs '
           'package.json package-lock.json').split()

def extract(archive, expected, dest, only=None):
    if hashlib.sha256(archive.read_bytes()).hexdigest() != expected:
        raise ValueError(f'Wrong SHA-256: {archive}')
    dest.mkdir(exist_ok=True)
    with zipfile.ZipFile(archive) as z:
        for entry in z.infolist():
            if entry.is_dir() or entry.filename.count('/') != 1:
                continue
            name = entry.filename.split('/')[1]
            if only is None or name in only:
                (dest/name).write_bytes(z.read(entry))

with tempfile.TemporaryDirectory() as tmp:
    base = Path(tmp)
    stage = base/'app'
    stage.mkdir()
    shutil.copyfile(sys.argv[3], stage/exe)
    shutil.copyfile(Path(sys.argv[3]).with_name('CloudWorkProbe.exe'), stage/'CloudWorkProbe.exe')
    shutil.copyfile(Path(sys.argv[3]).with_name('CloudWorkCapture.exe'), stage/'CloudWorkCapture.exe')
    shutil.copyfile(Path(sys.argv[3]).with_name('CloudWorkPreview.exe'), stage/'CloudWorkPreview.exe')
    runtime = Path(sys.argv[4])
    if len(sys.argv)>5:
        # Export only the public leaf certificate, even for a combined input PEM.
        subprocess.run(['openssl','x509','-in',sys.argv[5],'-out',stage/'development-public.pem'],check=True)
    for name in ('flutter_windows.dll', 'LICENSE.windows_flutter.md', 'data/icudtl.dat',
                 'data/app.so', 'data/flutter_assets/AssetManifest.bin'):
        if not (runtime/name).is_file():
            raise FileNotFoundError(runtime/name)
    for name in ('flutter_windows.dll', 'LICENSE.windows_flutter.md'):
        shutil.copyfile(runtime/name, stage/name)
    shutil.copytree(runtime/'data', stage/'data')
    check_ui(root, Path(sys.argv[3]), runtime, stage, dev=dev)
    for name in modules:
        (stage/name).parent.mkdir(parents=True,exist_ok=True)
        shutil.copyfile(root/name, stage/name)
    install_runtime(stage)
    package = {'name':'cloudwork-client','version':version,'type':'module'}
    (stage/'package-lock.json').unlink()
    extract(Path(sys.argv[1]),'e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f',stage,{'node.exe','LICENSE'})
    (stage/'LICENSE').rename(stage/'Node-LICENSE.txt')
    extract(Path(sys.argv[2]),'c64087ffe9b0d6b07bc1698ab792e93c90b4bc7d884017346c79b8ddb2ac4fab',stage/'driver')
    for name in ['driver/cua-driver.exe','driver/cua-driver-uia.exe','driver/LICENSE','driver/THIRD_PARTY_NOTICES.md','node.exe']:
        if not (stage/name).is_file(): raise FileNotFoundError(name)
    if dev:
        package.update(dev=True, build=candidate)
    else:
        package['usbMaintenanceSha256'] = stage_usbip(root, stage)
    (stage/'package.json').write_text(json.dumps(package))
    # Delete only files we ship; preserve user files and pairing state.
    manifest = base/'remove.nsh'
    with manifest.open('w', encoding='utf-8') as f:
        for path in sorted(stage.rglob('*'),reverse=True):
            op = 'RMDir' if path.is_dir() else 'Delete'
            rel = str(path.relative_to(stage)).replace('/', chr(92)).replace('$','$$')
            print(op, '"$INSTDIR'+chr(92)+rel+'"', file=f)
    subprocess.run(['makensis','-V2',*(['-DCLOUDWORK_DEV'] if dev else []),f'-DVERSION={version}{suffix}',f'-DSTAGE={stage}',f'-DOUTPUT={out}',f'-DCLEANUP={manifest}',str(root/'clients/windows/setup.nsi')],check=True)
digest = hashlib.sha256(out.read_bytes()).hexdigest()
out.with_suffix('.exe.sha256').write_text(f'{digest}  {out.name}\n')
print(out, digest)
