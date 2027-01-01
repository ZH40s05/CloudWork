"""Build the shared panel without touching another target’s Flutter cache."""
import argparse
import hashlib
import json
import platform
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parent.parent
PANEL = ROOT/'clients/flutter'
SOURCES = ['clients/flutter/lib/main.dart', 'clients/flutter/pubspec.yaml', 'clients/flutter/pubspec.lock',
           'clients/portable/linux.c', 'deploy/linux_ui.py']
RUNTIME = ['CloudWork', 'data/icudtl.dat', 'lib/libflutter_linux_gtk.so', 'lib/libapp.so',
           'data/flutter_assets/AssetManifest.bin', 'data/flutter_assets/NOTICES.Z', 'LICENSE.flutter_gtk.md']

def hashes(root, files):
    return {f: hashlib.sha256((root/f).read_bytes()).hexdigest() for f in files}

def stage_ui(src, base, target):
    record = json.loads((src/'inputs.json').read_text())
    if record != {'target': target, 'source': hashes(ROOT, SOURCES), 'runtime': hashes(src, RUNTIME)}:
        raise ValueError('Stale or incorrect GUI build; rerun linux_ui.py')
    for name in ['CloudWork', 'lib/libapp.so', 'lib/libflutter_linux_gtk.so']:
        with (src/name).open('rb') as binary:
            h = binary.read(20)
        if h[:6] != b'\x7fELF\x02\x01' or int.from_bytes(h[18:20],'little') != {'linux-arm64':183, 'linux-x64':62}[target]:
            raise ValueError('Incorrect native architecture: '+name)
    for name in ['lib', 'data']:
        shutil.copytree(src/name, base/name)
    for name in ['CloudWork', 'LICENSE.flutter_gtk.md']:
        shutil.copy2(src/name, base/name)
    shutil.copy2(ROOT/'deploy/install-linux.sh', base/'install-linux.sh')
    (base/'install-linux.sh').chmod(0o755)

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('destination', type=Path)
    parser.add_argument('--offline', action='store_true')
    parser.add_argument('--headers', type=Path, help='Optional extracted Debian sysroot (native host libraries)')
    opt = parser.parse_args()
    sdk = Path(os.environ['FLUTTER_ROOT']).resolve()
    if (sdk/'bin/internal/engine.version').read_text().strip() != '95122026668d749d712dbdb069255e7385e5029f':
        raise ValueError('Expected Flutter 3.50.3')
    arch = platform.machine()
    target = {'x86_64':'linux-x64','aarch64':'linux-arm64'}[arch]
    engine = sdk/'bin/cache/artifacts/engine'/(target+'-release')
    out = opt.destination.resolve()
    if out.exists():
        raise FileExistsError(out)
    out.parent.mkdir(exist_ok=True, parents=True)
    with tempfile.TemporaryDirectory(dir=out.parent) as tmp:
        work = Path(tmp)
        stage = work/'runtime'
        (stage/'lib').mkdir(parents=True)
        (stage/'data').mkdir()
        if opt.headers:
            inc = opt.headers.resolve()/'usr/include'
            triple = arch+'-linux-gnu'
            flags = ['-I'+str(inc/f) for f in ['','gtk-3.0','glib-2.0','atk-1.0','cairo','pango-1.0',
                     'gdk-pixbuf-2.0','harfbuzz','freetype2','pixman-1',triple]]
            flags.append('-I'+str(inc.parent/'lib'/triple/'glib-2.0/include'))
            flags += ['-l:lib'+n+'.so.0' for n in ['gtk-3','gdk-3','gio-2.0','gobject-2.0','glib-2.0']]
        else:
            flags = subprocess.check_output(['pkg-config','--cflags','--libs','gtk+-3.0'],text=True).split()
        subprocess.run(['cc','-O2','-Wall','-Wno-deprecated-declarations','-Werror=implicit-function-declaration',
                        '-I'+str(engine),ROOT/'clients/portable/linux.c','-o',stage/'CloudWork','-L'+str(engine),
                        '-lflutter_linux_gtk','-Wl,-rpath,$ORIGIN/lib',*flags],check=True)
        for name in ['pubspec.yaml','pubspec.lock']:
            shutil.copyfile(PANEL/name,work/name)
        for name in ['lib','test']:
            shutil.copytree(PANEL/name,work/name)
        def flutter(*args):
            subprocess.run([sdk/'bin/flutter',*args],cwd=work,check=True)
        flutter('pub','get','--enforce-lockfile',*(['--offline'] if opt.offline else []))
        flutter('test','--no-pub','--reporter','expanded')
        assets = stage/'data/flutter_assets'
        flutter('assemble','--output='+str(assets),'-dTargetPlatform='+target,'-dBuildMode=release',
                '-dTargetFile=lib/main.dart','-dTreeShakeIcons=false','copy_flutter_bundle')
        build = (assets/'.last_build_id').read_text().strip()
        subprocess.run([engine/'gen_snapshot','--deterministic','--snapshot_kind=app-aot-elf',
                        '--elf='+str(stage/'lib/libapp.so'),'--strip',work/'.dart_tool/flutter_build'/build/'app.dill'],check=True)
        shutil.copyfile(sdk/'bin/cache/artifacts/engine'/target/'icudtl.dat',stage/'data/icudtl.dat')
        shutil.copyfile(engine/'libflutter_linux_gtk.so',stage/'lib/libflutter_linux_gtk.so')
        shutil.copyfile(engine/'LICENSE.flutter_gtk.md',stage/'LICENSE.flutter_gtk.md')
        (stage/'inputs.json').write_text(json.dumps({'target':target,'source':hashes(ROOT,SOURCES),'runtime':hashes(stage,RUNTIME)}))
        stage.rename(out)

if __name__ == '__main__':
    main()
