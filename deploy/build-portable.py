"""Build a Linux or macOS client, optionally including a verified native panel."""
import tempfile
from pathlib import Path
from platform_build import args_for, stage_app, stage_driver, publish

MODULES = [
    'packages/protocol/browser.mjs', 'packages/protocol/device-channel.mjs',
    'clients/portable/session.mjs', 'clients/portable/client.mjs', 'packages/update.mjs', 'packages/client-core/device.mjs',
    'packages/client-core/discovery.mjs', 'packages/monitor/monitor.mjs', 'packages/client-core/preview.mjs',
    'packages/client-core/server-trust.mjs', 'packages/client-core/ssh.mjs', 'packages/client-core/tasks.mjs',
    'packages/protocol/discovery.mjs', 'packages/protocol/policy.mjs', 'packages/protocol/preview.mjs',
    'packages/protocol/update-transfer.mjs',
    'packages/client-core/files.mjs', 'packages/protocol/file-store.mjs', 'packages/protocol/file-transfer.mjs',
    'packages/protocol/ssh.mjs', 'packages/protocol/usb-endpoint.mjs', 'packages/protocol/usb.mjs',
    'packages/protocol/traffic-scheduler.mjs',
]
args = args_for('Client')
if args.ui:
    MODULES.extend([
        'packages/browser-bridge/index.mjs', 'packages/browser-bridge/install.mjs', 'packages/browser-bridge/native.mjs',
        'packages/browser-extension/manifest.json', 'packages/browser-extension/channel.js',
        'packages/browser-extension/page.js', 'packages/browser-extension/worker.js',
    ])
    MODULES.extend(['clients/portable/desktop.mjs', 'clients/portable/panel.mjs', 'clients/windows/tray.mjs',
                    'clients/windows/usb-maintenance.mjs', 'clients/windows/desktop-capture.mjs'])
with tempfile.TemporaryDirectory() as temp:
    base = Path(temp)/'cloudwork-client'
    stage_app(args, base, MODULES)
    stage_driver(args, base)
    if args.target.startswith('darwin-'):
        from macos_ui import verify_runtime
        verify_runtime(base, args.target)
    if args.ui:
        if args.target.startswith('darwin-'):
            from macos_ui import stage_ui
        else:
            from linux_ui import stage_ui
        stage_ui(args.ui, base, args.target)
    publish(args, base)
