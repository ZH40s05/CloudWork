"""Build the Linux x64 server with its verified Node runtime."""
import hashlib, json, shutil, sys, tarfile, tempfile
from pathlib import Path
from runtime_deps import install_runtime
from windows_usb import stage_usbip

root = Path(__file__).resolve().parents[1]
dist = root/'dist'
dist.mkdir(exist_ok=True)
version = json.loads((root/'package.json').read_text())['version']
runtime = Path(sys.argv[1])/'node-v24.22.3-linux-x64.tar.xz'
if hashlib.sha256(runtime.read_bytes()).hexdigest() != '4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb':
    raise ValueError(f'Incorrect SHA-256: {runtime}')

with tempfile.TemporaryDirectory() as temp:
    base = Path(temp)/'cloudwork-server'
    base.mkdir()
    for name in ['package.json','package-lock.json','server/hub.mjs','server/enrollment.mjs','server/permissions.mjs','server/access-requests.mjs','server/usb.mjs','server/ssh.mjs','packages/protocol/browser.mjs','packages/protocol/ssh.mjs','packages/protocol/usb.mjs','packages/protocol/usb-endpoint.mjs','server/advertise.mjs','server/sessions.mjs','server/cua-0.59.3.json',
                 'server/identity.mjs','server/client-update.mjs','server/legacy-update.mjs','server/monitor.mjs','server/metrics.js','server/metrics.css','server/usb-view.js','server/usb-view.css',
                 'server/update-cache.mjs','packages/protocol/update-transfer.mjs',
                 'server/files.mjs','packages/protocol/file-store.mjs','packages/protocol/file-transfer.mjs',
                 'packages/monitor/monitor.mjs','packages/monitor/monitor.ps1',
                 'server/preview.mjs','server/preview-view.js','server/preview-view.css','packages/protocol/preview.mjs',
                 'packages/preview-sdk/preview.mjs','packages/preview-sdk/README.md',
                 'server/names.mjs','server/login.html','server/admin.mjs','server/index.html','packages/protocol/policy.mjs','packages/protocol/discovery.mjs','packages/update.mjs']:
        (base/name).parent.mkdir(exist_ok=True, parents=True)
        shutil.copyfile(root/name, base/name)
    shutil.copyfile(root/'deploy/START.md',base/'START.md')
    shutil.copyfile(root/'deploy/cloudwork.service',base/'cloudwork.service')
    # Ship the one-click USB/IP preparation scripts with the server package.
    shutil.copytree(root/'deploy/usbip', base/'usbip', ignore=shutil.ignore_patterns('__pycache__'))
    if '--windows-usb' in sys.argv[2:]:
        payload = base/'windows-usb'
        payload.mkdir()
        stage_usbip(root, payload)
    install_runtime(base)
    (base/'package-lock.json').unlink()
    (base/'package.json').write_text(json.dumps(dict(name='cloudwork-server',version=version,type='module')))
    with tarfile.open(runtime) as bundle:
        prefix = runtime.name.removesuffix('.tar.xz')+'/'
        for name, dest in [('LICENSE','Node-LICENSE.txt'),('bin/node','node')]:
            with bundle.extractfile(prefix+name) as src, (base/dest).open('wb') as out:
                shutil.copyfileobj(src,out)
    (base/'node').chmod(0o755)
    shutil.copyfile(root/'deploy/cloudwork-server',base/'cloudwork-server')
    (base/'cloudwork-server').chmod(0o755)
    name = dist/f'CloudWork-Server-{version}-linux-x64'
    path = Path(shutil.make_archive(str(name),'gztar',base.parent,base.name))
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    Path(str(path)+'.sha256').write_text(f'{digest}  {path.name}\n')
    print(path.name,digest)
