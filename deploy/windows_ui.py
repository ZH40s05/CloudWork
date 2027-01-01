"""Reject stale UI build inputs before Windows packaging; not a signing mechanism."""
import hashlib
import json


def check_ui(root, tray, runtime, stage, *, dev=False):
    exe = "CloudWorkDev.exe" if dev else "CloudWork.exe"
    if tray.name != exe:
        raise ValueError(f"Wrong channel: expected {exe}")
    windows = root / "clients/windows"
    flutter = root / "clients/flutter"
    check(tray.with_name(exe + ".inputs.json"), {
        "Tray.cs": windows / "Tray.cs",
        "../../packages/windows-usb/Receiver.cs": root / "packages/windows-usb/Receiver.cs",
        "build-tray.ps1": windows / "build-tray.ps1",
        "CloudWork.ico": windows / "CloudWork.ico",
        exe: stage / exe,
    })
    check(runtime / "flutter.inputs.json", {
        "lib/main.dart": flutter / "lib/main.dart",
        "pubspec.lock": flutter / "pubspec.lock",
        "pubspec.yaml": flutter / "pubspec.yaml",
        "build.ps1": flutter / "build.ps1",
        "build/runtime/data/app.so": stage / "data/app.so",
    })


def check(manifest, files):
    expected = json.loads(manifest.read_text(encoding="ascii"))
    if not isinstance(expected, dict) or expected.keys() != files.keys():
        raise ValueError(f"Incomplete UI build inputs: {manifest}")
    for name, path in files.items():
        if hashlib.sha256(path.read_bytes()).hexdigest() != expected[name]:
            raise ValueError(f"Stale UI build: {name} differs from {manifest}; rebuild on Windows")
