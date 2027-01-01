"""Exercise actual staging checks on fake app binaries, without building an installer."""
import hashlib
import json
from pathlib import Path
import tempfile
import unittest

from deploy.windows_ui import check_ui


class BuildTests(unittest.TestCase):
    def test_sources_and_staged_files_must_match(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tray = root / "CloudWork.exe"
            windows = root / "clients/windows"
            flutter = root / "clients/flutter"
            (flutter / "lib").mkdir(parents=True)
            (root / "packages/windows-usb").mkdir(parents=True)
            windows.mkdir()
            (root / "data").mkdir()
            def verify():
                check_ui(root, tray, root, root)
            with self.assertRaises(FileNotFoundError):
                verify()
            groups = [(windows, "CloudWork.exe.inputs.json", ["Tray.cs", "../../packages/windows-usb/Receiver.cs", "build-tray.ps1", "CloudWork.ico"], "CloudWork.exe", tray),
                      (flutter, "flutter.inputs.json", ["build.ps1", "lib/main.dart", "pubspec.lock", "pubspec.yaml"],
                       "build/runtime/data/app.so", root / "data/app.so")]
            for base, manifest, sources, name, output in groups:
                files = {src: base / src for src in sources}
                files[name] = output
                for key, path in files.items():
                    path.write_text(key)
                hashes = {key: hashlib.sha256(path.read_bytes()).hexdigest() for key, path in files.items()}
                (root / manifest).write_text(json.dumps(hashes))
            verify()
            with self.assertRaisesRegex(ValueError, "Wrong channel"):
                check_ui(root, tray, root, root, dev=True)
            dev = root / "CloudWorkDev.exe"
            dev.write_bytes(b"isolated")
            with self.assertRaisesRegex(ValueError, "Wrong channel"):
                check_ui(root, dev, root, root)
            manifest = json.loads((root / "CloudWork.exe.inputs.json").read_text())
            del manifest["CloudWork.exe"]
            manifest[dev.name] = hashlib.sha256(dev.read_bytes()).hexdigest()
            (root / "CloudWorkDev.exe.inputs.json").write_text(json.dumps(manifest))
            check_ui(root, dev, root, root, dev=True)
            for path in [tray, root / "packages/windows-usb/Receiver.cs", windows / "Tray.cs", windows / "CloudWork.ico", flutter / "lib/main.dart", root / "data/app.so"]:
                original = path.read_bytes()
                path.write_text("stale")
                with self.assertRaisesRegex(ValueError, "Stale UI build"):
                    verify()
                path.write_bytes(original)
            verify()
