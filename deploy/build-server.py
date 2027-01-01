"""Build one portable server (default: Linux x64) from verified inputs."""
from pathlib import Path
import shutil
import tempfile
from platform_build import ROOT as root, args_for, stage_app, publish
from windows_usb import stage_usbip
from server_payload import MODULES

args = args_for('Server')
with tempfile.TemporaryDirectory() as temp:
    base = Path(temp)/'cloudwork-server'
    stage_app(args, base, MODULES)
    if args.target.startswith('darwin-'):
        from macos_ui import verify_runtime
        verify_runtime(base, args.target, client=False)
    if args.windows:
        shutil.copyfile(root/'server/identity-win.ps1', base/'server/identity-win.ps1')
        shutil.copyfile(root/'deploy/windows-server.cmd', base/'windows-server.cmd')
        script = (root/'deploy/windows-server.ps1').read_text(encoding='utf-8-sig')
        (base/'windows-server.ps1').write_text(script, encoding='utf-8-sig')
    if args.target.startswith('linux-'):
        shutil.copyfile(root/'deploy/cloudwork.service', base/'cloudwork.service')
        shutil.copyfile(root/'deploy/START.md', base/'START.md')
    if args.windows or args.windows_usb:
        payload = base/'windows-usb'
        payload.mkdir()
        stage_usbip(root, payload)
    publish(args, base)
