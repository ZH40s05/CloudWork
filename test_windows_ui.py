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
            windows.mkdir()
            (root / "data").mkdir()
            def verify():
                check_ui(root, tray, root, root)
            with self.assertRaises(FileNotFoundError):
                verify()
            groups = [(windows, "CloudWork.exe.inputs.json", ["Tray.cs", "build-tray.ps1"], "CloudWork.exe", tray),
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
            for path in [tray, windows / "Tray.cs", flutter / "lib/main.dart", root / "data/app.so"]:
                original = path.read_bytes()
                path.write_text("stale")
                with self.assertRaisesRegex(ValueError, "Stale UI build"):
                    verify()
                path.write_bytes(original)
            verify()
