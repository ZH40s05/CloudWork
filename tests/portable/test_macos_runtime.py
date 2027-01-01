"""Run with python3 -B tests/portable/test_macos_runtime.py on any build host."""
import plistlib
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]/'deploy'))
import macos_ui


class MacRuntimeTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.base = Path(directory.name)
        self.app = self.base/'driver/CuaDriver.app'
        self.driver = self.app/'Contents/MacOS/cua-driver'
        self.driver.parent.mkdir(parents=True)
        (self.app/'Contents/Info.plist').write_bytes(plistlib.dumps({
            'CFBundleIdentifier': 'com.trycua.driver', 'CFBundleExecutable': 'cua-driver'}))
        self.driver.write_bytes(struct.pack('>12I', 0xcafebabe, 2, 0x1000007, 0, 48, 1, 0, 0x100000c, 0, 49, 1, 0))
        self.node = self.base/'node'
        self.node.write_bytes(struct.pack('<II', 0xfeedfacf, 0x100000c))

    @patch('macos_ui.platform.system', return_value='Darwin')
    @patch('macos_ui.subprocess.run')
    def test_server_checks_node_only(self, run, _):
        macos_ui.verify_runtime(self.base, 'darwin-arm64', client=False)
        run.assert_called_once_with(['/usr/bin/codesign', '--verify', '--strict', '--all-architectures', self.node], check=True)
        with self.assertRaisesRegex(ValueError, 'Node'):
            macos_ui.verify_runtime(self.base, 'darwin-x64', client=False)

    @patch('macos_ui.platform.system', return_value='Linux')
    def test_cross_build_rejects_wrong_node_and_non_universal_driver(self, _):
        macos_ui.verify_runtime(self.base, 'darwin-arm64')
        with self.assertRaisesRegex(ValueError, 'Node'):
            macos_ui.verify_runtime(self.base, 'darwin-x64')
        self.driver.write_bytes(self.node.read_bytes())
        with self.assertRaisesRegex(ValueError, 'universal'):
            macos_ui.verify_runtime(self.base, 'darwin-arm64')

    @patch('macos_ui.platform.system', return_value='Darwin')
    @patch('macos_ui.subprocess.run')
    def test_native_build_fails_closed_on_invalid_signature(self, run, _):
        run.side_effect = [None, subprocess.CalledProcessError(1, 'codesign')]
        with self.assertRaises(subprocess.CalledProcessError):
            macos_ui.verify_runtime(self.base, 'darwin-arm64')
        self.assertEqual([call.args[0][-1] for call in run.call_args_list], [self.node, self.app])
        for call in run.call_args_list:
            self.assertEqual(call.args[0][:-1], ['/usr/bin/codesign', '--verify', '--strict', '--all-architectures'])
            self.assertTrue(call.kwargs['check'])


if __name__ == '__main__':
    unittest.main()
