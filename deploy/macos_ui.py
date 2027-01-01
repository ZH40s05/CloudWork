"""Build the native menu bar host and assemble a self-contained, local-use .app on macOS."""
import argparse
import hashlib
import json
import platform
import plistlib
from pathlib import Path
import shutil
import struct
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parent.parent
PANEL = ROOT/'clients/flutter'
NATIVE = ROOT/'clients/portable'
SWIFT = ['AppDelegate.swift', 'MainFlutterWindow.swift']

def sources():
    return {str(p.relative_to(ROOT)): hashlib.sha256(p.read_bytes()).hexdigest() for p in [
        PANEL/'lib/main.dart', PANEL/'pubspec.yaml', PANEL/'pubspec.lock', *[NATIVE/s for s in SWIFT], Path(__file__).resolve()]}

def native():
    if platform.system() != 'Darwin':
        raise RuntimeError('Apple SDK, native Flutter 3.50.3 and Xcode are required')
    return {'arm64':'darwin-arm64','x86_64':'darwin-x64'}[platform.machine()]

def verify_runtime(base, target, *, client=True):
    # The archive hashes are pinned by stage_app/stage_driver. Cross-builds can
    # check the selected Mach-O CPU and bundle, but not Apple trust or TCC.
    cpus = {'darwin-x64': 0x01000007, 'darwin-arm64': 0x0100000c}
    node = base/'node'
    with node.open('rb') as runtime:
        if runtime.read(8) != struct.pack('<II', 0xfeedfacf, cpus[target]):
            raise ValueError('Unexpected Node architecture')
    components = [node]
    if client:
        app = base/'driver/CuaDriver.app'
        info = plistlib.loads((app/'Contents/Info.plist').read_bytes())
        if (info.get('CFBundleIdentifier'), info.get('CFBundleExecutable')) != ('com.trycua.driver', 'cua-driver'):
            raise ValueError('Unexpected Cua Driver bundle')
        with (app/'Contents/MacOS/cua-driver').open('rb') as driver:
            if driver.read(8) != struct.pack('>II', 0xcafebabe, 2) or {
                struct.unpack('>5I', driver.read(20))[0] for _ in range(2)
            } != set(cpus.values()):
                raise ValueError('Expected a universal Cua Driver')
        components.append(app)
    if platform.system() == 'Darwin':
        for component in components:
            subprocess.run(['/usr/bin/codesign', '--verify', '--strict', '--all-architectures', component], check=True)

def stage_ui(src, base, target):
    if target != native() or json.loads((src/'inputs.json').read_text()) != sources():
        raise ValueError('Rebuild the macOS runner for this target and source tree')
    app = base/'CloudWork.app'
    shutil.copytree(src/'CloudWork.app',app,symlinks=True)
    runtime = app/'Contents/Resources/client'
    runtime.mkdir()
    for path in list(base.iterdir()):
        if path != app:
            path.rename(runtime/path.name)
    # Never re-sign the upstream Cua bundle. Release signing and notarization are separate.
    arch = 'arm64' if target == 'darwin-arm64' else 'x86_64'
    subprocess.run(['/usr/bin/lipo', app/'Contents/MacOS/CloudWork', '-verify_arch', arch], check=True)
    subprocess.run(['/usr/bin/codesign','--force','--sign','-',app],check=True)
    subprocess.run(['/usr/bin/codesign','--verify','--strict','--all-architectures',app],check=True)
    launcher = base/'cloudwork-client'
    launcher.write_text('#!/bin/sh\nset -eu\nbase=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\n'
                        'if [ $# -eq 0 ] || [ "$1" = --gui ]; then exec open "$base/CloudWork.app"; fi\n'
                        'if [ "$1" = --login ]; then exec "$base/CloudWork.app/Contents/MacOS/CloudWork" --login; fi\n'
                        'exec "$base/CloudWork.app/Contents/Resources/client/cloudwork-client" "$@"\n')
    launcher.chmod(0o755)

def main():
    native()
    parser = argparse.ArgumentParser()
    parser.add_argument('destination',type=Path)
    args = parser.parse_args()
    out = args.destination.resolve()
    if out.exists(): raise FileExistsError(out)
    sdk = json.loads(subprocess.check_output(['flutter','--version','--machine']))
    if sdk['frameworkVersion'] != '3.50.3': raise ValueError('Expected Flutter 3.50.3')
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)/'cloudwork_panel'
        subprocess.run(['flutter','create','--platforms=macos','--org=io.cloudwork','--no-pub',work],check=True)
        for name in ['pubspec.yaml','pubspec.lock','lib/main.dart']:
            shutil.copyfile(PANEL/name,work/name)
        runner = work/'macos/Runner'
        for file in SWIFT: shutil.copyfile(NATIVE/file,runner/file)
        (runner/'Configs/AppInfo.xcconfig').write_text('PRODUCT_NAME = CloudWork\nPRODUCT_BUNDLE_IDENTIFIER = io.cloudwork.Client\nPRODUCT_COPYRIGHT = CloudWork\n')
        # Developer ID style distribution, not a Mac App Store sandbox. TCC still applies.
        (runner/'Release.entitlements').write_bytes(plistlib.dumps({}))
        info = runner/'Info.plist'
        values = plistlib.loads(info.read_bytes())
        values['NSLocalNetworkUsageDescription'] = '发现用户选择的 CloudWork 服务端并建立设备连接。'
        values['NSAppleEventsUsageDescription'] = '根据本机授权操作用户选择的桌面应用。'
        info.write_bytes(plistlib.dumps(values))
        subprocess.run(['flutter','pub','get','--enforce-lockfile'],cwd=work,check=True)
        subprocess.run(['flutter','build','macos','--release','--no-pub'],cwd=work,check=True)
        out.mkdir(parents=True)
        shutil.copytree(work/'build/macos/Build/Products/Release/CloudWork.app',out/'CloudWork.app',symlinks=True)
        (out/'inputs.json').write_text(json.dumps(sources()))

if __name__ == '__main__':
    main()
