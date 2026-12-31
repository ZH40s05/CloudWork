"""Build the Windows x64 Hub using the pinned Node runtime and locked dependencies."""
import argparse, hashlib, json, shutil, subprocess, sys, tempfile, zipfile
from pathlib import Path
from runtime_deps import install_runtime

root = Path(__file__).resolve().parents[1]
version = json.loads((root / 'package.json').read_text())['version']
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('inputs', type=Path)
parser.add_argument('--zip-only', action='store_true', help='Skip the NSIS installer')
args = parser.parse_args()
if not args.zip_only and not shutil.which('makensis'):
    parser.error('Install NSIS 3 and put makensis on PATH, or specify --zip-only')
runtime = args.inputs / 'node-v24.22.3-win-x64.zip'
if hashlib.sha256(runtime.read_bytes()).hexdigest() != 'e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f':
    raise ValueError('Incorrect Node archive SHA-256')
MODULES = [
    'packages/protocol/browser.mjs',
    'server/hub.mjs', 'server/enrollment.mjs', 'server/permissions.mjs',
    'server/access-requests.mjs', 'server/usb.mjs', 'server/ssh.mjs',
    'packages/protocol/ssh.mjs', 'packages/protocol/usb-windows-names.mjs', 'packages/protocol/usb.mjs', 'packages/protocol/usb-endpoint.mjs',
    'server/advertise.mjs', 'server/sessions.mjs', 'server/cua-0.59.3.json',
    'server/identity.mjs', 'server/client-update.mjs', 'server/legacy-update.mjs',
    'server/update-cache.mjs', 'packages/protocol/update-transfer.mjs',
    'server/files.mjs', 'packages/protocol/file-store.mjs', 'packages/protocol/file-transfer.mjs',
    'server/monitor.mjs', 'server/metrics.js', 'server/metrics.css',
    'packages/monitor/monitor.mjs', 'packages/monitor/monitor.ps1',
    'server/usb-view.js', 'server/usb-view.css', 'server/preview.mjs',
    'server/preview-view.js', 'server/preview-view.css', 'packages/protocol/preview.mjs',
    'packages/preview-sdk/preview.mjs', 'packages/preview-sdk/README.md', 'server/names.mjs',
    'server/login.html', 'server/admin.mjs', 'server/index.html',
    'packages/protocol/policy.mjs', 'packages/protocol/discovery.mjs', 'packages/update.mjs',
]
out = root / 'dist' / f'CloudWork-Server-{version}-win-x64.zip'
checksum = out.with_suffix('.zip.sha256')
setup = out.with_name(out.stem + '-Setup.exe')
if not args.zip_only and (setup.exists() or setup.with_suffix('.exe.sha256').exists()):
    raise FileExistsError(setup)
out.parent.mkdir(exist_ok=True)
if out.exists() or checksum.exists():
    raise FileExistsError(out)
with tempfile.TemporaryDirectory() as temp:
    app = Path(temp) / 'cloudwork-server'
    for name in [*MODULES, 'server/identity-win.ps1', 'package.json', 'package-lock.json']:
        (app / name).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(root / name, app / name)
    for name in ('cloudwork-server.cmd', 'windows-server.cmd', 'windows-server.ps1'):
        shutil.copyfile(root / 'deploy' / name, app / name)
    shutil.copyfile(root / 'deploy/WINDOWS.md', app / 'PLATFORMS.md')
    from windows_ui import check
    desktop = root / "apps/windows-server"
    native = desktop / "build"
    flutter = desktop / "flutter"
    ui = flutter / "build/runtime"
    check(native / "desktop.inputs.json", {name: desktop / name for name in (
        "ServerApp.cs", "PrepareUpgrade.cs", "build/PrepareUpgrade.exe", "desktop.js", "build.ps1", "../../clients/windows/CloudWork.ico", "build/CloudWorkServer.exe")})
    check(ui / "flutter.inputs.json", {name: flutter / name for name in (
        "lib/main.dart", "lib/shell.dart", "lib/local.dart", "pubspec.lock", "pubspec.yaml", "build.ps1", "build/runtime/data/app.so")})
    for name in ("CloudWorkServer.exe", "WebView2Loader.dll", "Microsoft.Web.WebView2.Core.dll",
                 "Microsoft.Web.WebView2.WinForms.dll", "WebView2-LICENSE.txt", "WebView2-NOTICE.txt"):
        shutil.copyfile(native / name, app / name)
    for name in ("flutter_windows.dll", "LICENSE.windows_flutter.md"):
        shutil.copyfile(ui / name, app / name)
    for name in ("icudtl.dat", "app.so", "flutter_assets/AssetManifest.bin"):
        if not (ui / "data" / name).is_file():
            raise FileNotFoundError(name)
    shutil.copytree(ui / "data", app / "data", ignore=shutil.ignore_patterns(".last_build_id"))
    install_runtime(app)
    (app / 'package-lock.json').unlink()
    if any((app / 'node_modules').rglob('*.node')):
        raise ValueError('Unexpected host-specific native module')
    metadata = dict(name=app.name, type='module', version=version, target='win-x64')
    (app / 'package.json').write_text(json.dumps(metadata))
    with zipfile.ZipFile(runtime) as src:
        for name, dest in [('node.exe', 'node.exe'), ('LICENSE', 'Node-LICENSE.txt')]:
            with src.open(runtime.stem + '/' + name) as data, (app / dest).open('xb') as target:
                shutil.copyfileobj(data, target)
    with zipfile.ZipFile(out, 'x', zipfile.ZIP_DEFLATED) as bundle:
        for item in sorted(app.rglob('*')):
            if item.is_symlink():
                raise ValueError(item)
            if item.is_file():
                bundle.write(item, item.relative_to(temp))
digest = hashlib.sha256(out.read_bytes()).hexdigest()
with checksum.open('x', encoding='ascii') as stream:
    print(digest, out.name, sep='  ', file=stream)
print(out.name, digest)
if not args.zip_only:
    subprocess.run([sys.executable, str(root / 'deploy/build-windows-installer.py'), str(out)], check=True)
