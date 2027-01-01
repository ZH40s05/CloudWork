"""One verified native USB component for CloudWork clients and servers."""
import hashlib
import json
import shutil


def stage_usbip(root, stage):
    """Stage only the helper and seven pinned signed driver files."""
    vendor = root/'clients/windows/vendor/usbip'
    out_dir = root/'clients/windows/bin'
    helper = out_dir/'CloudWorkUsbHelper.exe'
    if not helper.is_file():
        raise FileNotFoundError(f'{helper} is missing: build it with clients/windows/build-helper.ps1 on Windows x64')
    manifest_path = out_dir/'CloudWorkUsbHelper.manifest.json'
    if not manifest_path.is_file():
        raise FileNotFoundError(f'{manifest_path} is missing: rebuild the helper with clients/windows/build-helper.ps1')
    manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
    if not isinstance(manifest, dict) or manifest.get('schema') != 1:
        raise ValueError(f'{manifest_path} has an unsupported format')
    sources = manifest.get('sources')
    source_names = {'UsbHelper.cs', 'UsbExport.cs', 'UsbCapture.cs', 'UsbImport.cs', 'PinnedHashes.g.cs', 'build-helper.ps1'}
    if not isinstance(sources, dict) or set(sources) != source_names:
        raise ValueError(f'{manifest_path} does not bind the exact helper source set')
    for name, expected in sources.items():
        path = (out_dir/name) if name == 'PinnedHashes.g.cs' else (root/'packages/windows-usb'/name)
        if not path.is_file() or hashlib.sha256(path.read_bytes()).hexdigest() != expected:
            raise ValueError(f'{manifest_path} is stale for source {name}')
    helper_record = manifest.get('helper')
    helper_hash = hashlib.sha256(helper.read_bytes()).hexdigest()
    if not isinstance(helper_record, dict) or helper_record.get('file') != helper.name or helper_record.get('sha256') != helper_hash:
        raise ValueError(f'{manifest_path} does not match the current helper executable')
    driver_hashes = manifest.get('drivers')
    if not isinstance(driver_hashes, dict) or len(driver_hashes) != 7:
        raise ValueError(f'{manifest_path} must pin exactly seven driver files')
    usbip = stage/'usbip'
    usbip.mkdir()
    driver_dir = usbip/'Drivers'
    driver_dir.mkdir()
    placed = {}

    def copy_drivers(product):
        dest = driver_dir
        kind = 'driver'
        source = vendor/product/kind
        files = sorted(p for p in source.iterdir() if p.is_file() and not p.name.lower().startswith('usbip2_filter.')) if source.is_dir() else []
        if not files:
            raise FileNotFoundError(f'{source} is missing or empty: the staged vendor files are incomplete')
        for path in files:
            if path.name.lower() in placed:
                raise FileExistsError(f'vendor file name collision: {placed[path.name.lower()]} and {path}')
            placed[path.name.lower()] = path
            if path.name not in driver_hashes:
                raise ValueError(f'{path.name} is not in the helper driver pin table')
            actual = hashlib.sha256(path.read_bytes()).hexdigest()
            if actual != driver_hashes[path.name]:
                raise ValueError(f'driver SHA-256 mismatch for {path.name}: helper pins {driver_hashes[path.name]}, source has {actual}')
            shutil.copyfile(path, dest/path.name)
        return [p.name for p in files]

    win2_drivers = copy_drivers('usbip-win2')
    host_drivers = copy_drivers('usbipd-win')
    if len(win2_drivers) + len(host_drivers) != 7 or set(driver_hashes) != {path.name for path in placed.values()}:
        raise ValueError(f'Expected exactly seven pinned drivers, found {len(win2_drivers) + len(host_drivers)}')
    for product in ('usbip-win2', 'usbipd-win'):
        for name in ('LICENSE', 'SOURCE.txt'):
            source = vendor/product/name
            if not source.is_file():
                raise FileNotFoundError(f'{source} is missing: the staged vendor files are incomplete')
            notice = stage/'licenses'/'usbip'/f'{product}-{name}'
            notice.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, notice)
    shutil.copyfile(helper, stage/'CloudWorkUsbHelper.exe')
    shutil.copyfile(manifest_path, stage/'CloudWorkUsbHelper.manifest.json')
    if hashlib.sha256((stage/'CloudWorkUsbHelper.exe').read_bytes()).hexdigest() != helper_hash:
        raise ValueError('staged helper executable changed during packaging')
    if len([p for p in driver_dir.iterdir() if p.is_file()]) != 7 or any(p.is_file() for p in usbip.iterdir()):
        raise ValueError('staged USB payload must contain only seven drivers under Drivers/')
    source_dest = stage/'licenses'/'usbip'/'source'
    source_dest.mkdir(parents=True, exist_ok=True)
    for name in sources:
        source = (out_dir/name) if name == 'PinnedHashes.g.cs' else (root/'packages/windows-usb'/name)
        if not source.is_file():
            raise FileNotFoundError(f'{source} is missing: the helper source package is incomplete')
        shutil.copyfile(source, source_dest/name)
    return helper_hash
