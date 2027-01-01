"""Pinned platform archives. Never execute a foreign runtime or copy the build host’s node_modules."""
import argparse
import hashlib
import json
import re
import shutil
import tarfile
import zipfile
from pathlib import Path
from runtime_deps import install_runtime

ROOT = Path(__file__).resolve().parents[1]
VERSION = json.loads((ROOT/'package.json').read_text())['version']
NODES = {
    'linux-x64': ('node-v24.22.3-linux-x64.tar.xz', '4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb'),
    'win-x64': ('node-v24.22.3-win-x64.zip', 'e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f'),
    'darwin-arm64': ('node-v24.22.3-darwin-arm64.tar.gz', 'ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd'),
    'linux-arm64': ('node-v24.22.3-linux-arm64.tar.xz', '6e51a2ada00f0011cc266f65d98922b403d7ad88f809ca2aa615a5fe1ce6e86c'),
    'darwin-x64': ('node-v24.22.3-darwin-x64.tar.gz', '977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7'),
}
DRIVERS = {
    'darwin': ('cua-driver-rs-0.59.3-darwin-universal.tar.gz', '4ac425c6d414771425ee2ce7e594046807d5159d5aa54a6fd97cf0fb1cd6032d'),
    'linux-arm64': ('cua-driver-rs-0.59.3-linux-arm64.tar.gz', '7e0a0e6d1967efcfba2abfdf7b2100ee66fd11e3701f9f4822c2fc1d2d64cee9'),
    'linux-x64': ('cua-driver-rs-0.59.3-linux-x86_64.tar.gz', 'e2f6ca36bce94e0a3143a802fff434322431ef2315e0b5b7bcbb760285b28598'),
}


def args_for(product):
    parser = argparse.ArgumentParser()
    parser.add_argument('inputs', type=Path, help='Directory with the pinned official Node and Cua archives')
    choices = list(NODES) if product == 'Server' else [t for t in NODES if t != 'win-x64']
    parser.add_argument('--target', choices=choices, default='linux-x64')
    parser.add_argument('--candidate', help='Write only to dist/candidates/LABEL')
    if product == 'Server':
        parser.add_argument('--windows-usb', action='store_true', help='Include the pinned Windows helper payload')
    else:
        parser.add_argument('--ui', type=Path, help='Include the native Flutter runner for this target')
    args = parser.parse_args()
    dest = ROOT/'dist'
    suffix = ''
    if args.candidate is not None:
        if not re.fullmatch(r'[a-z0-9][a-z0-9-]{0,39}', args.candidate):
            parser.error('Invalid candidate name')
        dest = dest/'candidates'/args.candidate
        suffix = '-' + args.candidate
    args.windows = args.target.startswith('win-')
    extension = 'zip' if args.windows else 'tar.gz'
    args.output = dest/f'CloudWork-{product}-{VERSION}{suffix}-{args.target}.{extension}'
    args.checksum = Path(str(args.output)+'.sha256')
    if args.output.exists() or args.checksum.exists():
        raise FileExistsError(args.output)
    return args


def verified(inputs, reference):
    name, digest = reference
    source = inputs/name
    if hashlib.sha256(source.read_bytes()).hexdigest() != digest:
        raise ValueError(f'Incorrect SHA-256: {name}')
    return source


def copy_member(bundle, member, target, executable=False):
    target.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(bundle, zipfile.ZipFile):
        src = bundle.open(member)
    else:
        entry = bundle.getmember(member)
        if not entry.isfile():
            raise ValueError(member)
        src = bundle.extractfile(entry)
    with src, target.open('xb') as out:
        shutil.copyfileobj(src, out)
    target.chmod(0o755 if executable else 0o644)


def stage_app(args, base, modules):
    archive = verified(args.inputs, NODES[args.target])
    prefix = archive.name.split('.tar.')[0].removesuffix('.zip') + '/'
    base.mkdir()
    for name in [*modules, 'package.json', 'package-lock.json']:
        (base/name).parent.mkdir(exist_ok=True, parents=True)
        shutil.copyfile(ROOT/name, base/name)
    shutil.copyfile(ROOT/'docs/platforms.md', base/'PLATFORMS.md')
    shutil.copyfile(ROOT/'docs/browser.md', base/'browser.md')
    install_runtime(base)
    (base/'package-lock.json').unlink()
    if any((base/'node_modules').rglob('*.node')):
        raise ValueError('Unexpected host-specific native module')
    metadata = dict(name=base.name, type='module', version=VERSION, target=args.target)
    if args.candidate:
        metadata['build'] = args.candidate
    (base/'package.json').write_text(json.dumps(metadata))
    if args.windows:
        with zipfile.ZipFile(archive) as src:
            copy_member(src, prefix+'node.exe', base/'node.exe', True)
            copy_member(src, prefix+'LICENSE', base/'Node-LICENSE.txt')
    else:
        with tarfile.open(archive) as src:
            copy_member(src, prefix+'bin/node', base/'node', True)
            copy_member(src, prefix+'LICENSE', base/'Node-LICENSE.txt')
    launcher = base.name + ('.cmd' if args.windows else '')
    shutil.copyfile(ROOT/'deploy'/launcher, base/launcher)
    (base/launcher).chmod(0o755)
    if args.target.startswith('linux-'):
        shutil.copytree(ROOT/'deploy/usbip', base/'usbip', ignore=shutil.ignore_patterns('__pycache__'))


def stage_driver(args, base):
    darwin = args.target.startswith('darwin-')
    archive = verified(args.inputs, DRIVERS['darwin' if darwin else args.target])
    prefix = archive.name.removesuffix('.tar.gz') + '/'
    driver = base/'driver'
    with tarfile.open(archive) as src:
        for name in ['LICENSE', 'THIRD_PARTY_NOTICES.md']:
            copy_member(src, prefix+name, driver/name)
        if darwin:
            # Copy the signed upstream bundle as a unit; no post-processing of Mach-O files.
            for entry in src.getmembers():
                if entry.isfile() and entry.name.startswith(prefix+'CuaDriver.app/'):
                    name = Path(entry.name.removeprefix(prefix))
                    if name.is_absolute() or '..' in name.parts:
                        raise ValueError(entry.name)
                    copy_member(src, entry.name, driver/name, bool(entry.mode & 0o111))
            for required in ('MacOS/cua-driver', 'Info.plist', '_CodeSignature/CodeResources'):
                if not (driver/'CuaDriver.app/Contents'/required).is_file():
                    raise ValueError(required)
        else:
            for name in ['cua-driver', 'cua-cursor-theme']:
                copy_member(src, prefix+name, driver/name, True)
            copy_member(src, prefix+'wayland-helper/README.md', driver/'Wayland.md')


def publish(args, base):
    args.output.parent.mkdir(parents=True, exist_ok=True)
    kind = 'zip' if args.windows else 'gztar'
    path = Path(shutil.make_archive(str(base.parent/'payload'), kind, base.parent, base.name))
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    with args.output.open('xb') as dest, path.open('rb') as src:
        shutil.copyfileobj(src, dest)
    with args.checksum.open('x', encoding='ascii') as f:
        print(digest, args.output.name, sep='  ', file=f)
    print(args.output, digest)
