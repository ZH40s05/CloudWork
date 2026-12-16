"""Create Compose and native server archives from verified Node.js distributions."""
import hashlib, json, shutil, subprocess, sys, tarfile, tempfile, zipfile
from pathlib import Path

root = Path(__file__).resolve().parents[1]
dist = root/'dist'
dist.mkdir(exist_ok=True)
version = json.loads((root/'package.json').read_text())['version']
archives = {
    'node-v24.22.3-darwin-arm64.tar.gz': 'ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd',
    'node-v24.22.3-darwin-x64.tar.gz': '977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7',
    'node-v24.22.3-linux-arm64.tar.xz': '6e51a2ada00f0011cc266f65d98922b403d7ad88f809ca2aa615a5fe1ce6e86c',
    'node-v24.22.3-linux-x64.tar.xz': '4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb',
    'node-v24.22.3-win-x64.zip': 'e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f',
}

def archive(stage, target, windows=False):
    name = f'CloudWork-Server-{version}-{target}'
    fmt = 'zip' if windows else 'gztar'
    path = Path(shutil.make_archive(str(dist/name), fmt, stage.parent, stage.name))
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    Path(str(path)+'.sha256').write_text(f'{digest}  {path.name}\n')
    print(path.name, path.stat().st_size, flush=True)

def runtime(src, stage, windows):
    if hashlib.sha256(src.read_bytes()).hexdigest() != archives[src.name]:
        raise ValueError(f'Incorrect SHA-256: {src.name}')
    prefix = src.name.split('.tar.')[0].removesuffix('.zip')+'/'
    with (zipfile.ZipFile(src) if windows else tarfile.open(src)) as bundle:
        for entry in ['LICENSE', 'node.exe' if windows else 'bin/node']:
            stream = bundle.open(prefix+entry) if windows else bundle.extractfile(prefix+entry)
            dest = stage/('Node-LICENSE.txt' if entry=='LICENSE' else Path(entry).name)
            with stream, dest.open('wb') as f:
                shutil.copyfileobj(stream, f)
            if entry=='bin/node': dest.chmod(0o755)

with tempfile.TemporaryDirectory() as temp:
    base = Path(temp)/'base'
    base.mkdir()
    for name in ['package.json','package-lock.json','server/hub.mjs','server/advertise.mjs','server/sessions.mjs',
                 'server/admin.mjs','server/index.html','packages/protocol/policy.mjs','packages/protocol/discovery.mjs','packages/update.mjs']:
        (base/name).parent.mkdir(exist_ok=True, parents=True)
        shutil.copyfile(root/name, base/name)
    shutil.copyfile(root/'deploy/START.md',base/'START.md')
    subprocess.run(['npm','ci','--omit=dev','--ignore-scripts','--no-bin-links','--no-audit','--no-fund'],cwd=base,check=True)
    (base/'package-lock.json').unlink()
    (base/'package.json').write_text(json.dumps(dict(name='cloudwork-server',version=version,type='module')))
    compose = Path(temp)/'CloudWork-Docker'
    shutil.copytree(base,compose)
    shutil.copyfile(root/'compose.yaml',compose/'compose.yaml')
    (compose/'tls').mkdir()
    (compose/'example.env').write_text('CW_DEVICE_BIND=127.0.0.1\nCW_CERT=/tls/fullchain.pem\nCW_KEY=/tls/privkey.pem\n')
    dockerfile=(root/'Dockerfile').read_text().splitlines()
    lines = [line for line in dockerfile if not line.startswith(('COPY package.json','RUN npm ci'))]
    lines[3:3] = ['COPY package.json ./','COPY node_modules/ node_modules/']
    (compose/'Dockerfile').write_text('\n'.join(lines)+'\n')
    (compose/'.dockerignore').write_text('tls/\n.env\n.git/\n')
    archive(compose,'compose',True)
    if '--compose-only' in sys.argv: sys.exit(0)
    for filename in archives:
        target = filename.split('24.22.3-')[1].split('.')[0]
        windows = target.startswith('win-')
        stage = Path(temp)/('CloudWork-Server-'+target)
        shutil.copytree(base,stage)
        runtime(Path(sys.argv[1])/filename,stage,windows)
        if windows:
            (stage/'Start-Server.cmd').write_bytes(b'@echo off\r\nsetlocal\r\nchcp 65001 >nul\r\ncd /d "%~dp0"\r\nif not defined CW_HOME set "CW_HOME=%USERPROFILE%\\.cloudwork-server"\r\n"%~dp0node.exe" server\\hub.mjs\r\npause\r\n')
        else:
            launch=stage/'Start-Server.command'
            launch.write_text('#!/bin/sh\nset -eu\ncd "$(dirname "$0")"\nexport CW_HOME="${CW_HOME:-$HOME/.cloudwork-server}"\nexec ./node server/hub.mjs\n')
            launch.chmod(0o755)
        archive(stage,target,windows)
