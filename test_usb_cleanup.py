"""In-memory tests for the Linux helper; no socket, driver or sysfs access."""
import contextlib
import io
import json
from pathlib import Path
import runpy
import threading
import unittest
from unittest.mock import MagicMock, Mock


BUS = '1-3'
FIRST = '123e4567-e89b-12d3-a456-426614174000'
SECOND = '123e4567-e89b-12d3-a456-426614174001'
HELPER = Path(__file__).parent / 'deploy/usbip/cloudwork-usbip-helper.py'


class CleanupTests(unittest.TestCase):
    def setUp(self):
        # Each test gets its own module, locks, receipts, and fake kernel.
        env = runpy.run_path(str(HELPER))['main'].__globals__
        self.env = env
        self.driver = 'usb'
        self.identity = 1
        self.writes = []
        self.restore = True
        self.status = '1'
        env.update(device_identity=lambda _: self.identity, device_driver=lambda _: self.driver,
                   exportable=lambda _: True, ensure_module=lambda _: None, module_ready=lambda _: True,
                   pack_device=lambda *_: bytes(312), read_text=self.read, write_text=self.write,
                   socket=Mock(socketpair=lambda: (MagicMock(), MagicMock())), shutdown=lambda _: None,
                   bridge=lambda *_: None, SYS='/fake')

    def read(self, filename):
        if filename.endswith('/match_busid'):
            return ''
        self.assertTrue(filename.endswith('/usbip_status'))
        return self.status

    def write(self, filename, value):
        attr = Path(filename).name
        self.writes.append(attr)
        if attr == 'unbind':
            self.driver = ''
        elif attr == 'bind':
            self.driver = 'usbip-host'
        elif attr == 'rebind' and self.restore:
            self.driver = 'usb'

    def run_request(self, argv, requested=BUS):
        e = self.env
        wire = MagicMock()
        wire.recv.side_effect = [e['COMMON'].pack(e['VERSION'], e['IMPORT_REQUEST'], 0), e['field'](requested)]
        e['read_request'] = lambda _: argv
        with contextlib.redirect_stderr(io.StringIO()):
            e['serve_client'](wire, threading.Semaphore(), (threading.Lock(), {}))
        return json.loads(wire.sendall.call_args_list[0].args[0])

    def export(self, lease=FIRST, mode='bind', requested=BUS):
        return self.run_request(['export', BUS, mode, lease], requested)

    def receipt(self, lease=FIRST, bus=BUS):
        return self.env['command'](['cleanup-result', bus, lease])

    def check_success(self, state, lease=FIRST):
        result = self.receipt(lease)
        self.assertEqual(result['code'], 0, result['err'])
        self.assertEqual(json.loads(result['out']), {
            'busid': BUS, 'leaseId': lease, 'cleaned': True, 'state': state})
        self.assertEqual(self.receipt(lease), result)

    def test_generation_and_repeated_receipts(self):
        self.assertEqual(json.loads(self.env['command'](['cloudwork-status'])['out'])['cleanupV'], 2)
        self.assertEqual(self.export()['out'], 'lease:' + FIRST)
        self.check_success('restored')
        self.assertNotEqual(self.receipt(bus='1-4')['code'], 0)
        self.assertNotEqual(self.receipt(SECOND)['code'], 0)
        self.assertNotEqual(self.env['command'](['cleanup-result', BUS])['code'], 0)
        self.assertNotEqual(self.export()['code'], 0)
        self.restore = False
        self.export(SECOND)
        self.check_success('restored')
        failure = self.receipt(SECOND)
        self.assertNotEqual(failure['code'], 0)
        self.assertIn('未恢复', failure['err'])
        self.assertEqual(self.receipt(SECOND), failure)

    def test_preexisting_binding(self):
        self.driver = 'usbip-host'
        self.export(mode='shared')
        self.export(SECOND, 'bind')
        self.check_success('not_owned')
        self.check_success('not_owned', SECOND)
        self.assertEqual(self.writes, ['usbip_sockfd', 'usbip_sockfd'])

    def test_legacy_compatible_and_separate(self):
        legacy = ['cleanup-result', BUS]
        self.assertEqual(self.run_request(['export', BUS, 'bind']), self.env['answer']())
        self.assertNotEqual(self.receipt()['code'], 0)
        self.assertEqual(self.env['command'](legacy)['code'], 0)
        self.assertNotEqual(self.env['command'](legacy)['code'], 0)
        self.run_request(['export', BUS, 'bind'])
        self.export()
        self.assertNotEqual(self.env['command'](legacy)['code'], 0)
        self.check_success('restored')

    def test_no_import_never_touches_device(self):
        self.export(requested='1-7')
        self.check_success('untouched')
        self.assertFalse(self.writes)

    def test_invalid_arguments(self):
        for args in (['export', BUS, 'bind', 'bad'], ['export', BUS, 'bind', FIRST, 'extra'],
                     ['export', BUS, 'invalid', FIRST], ['export', '../x', 'bind', FIRST],
                     ['cleanup-result', BUS, 'not-a-lease']):
            self.assertEqual(self.run_request(args)['code'], 64)
        self.assertFalse(self.writes)
        self.assertFalse(self.env['cleanup_results'])

    def test_replacement_and_pending_are_not_success(self):
        def replace(*_):
            self.assertNotEqual(self.receipt()['code'], 0)
            self.identity = 2
        self.env['bridge'] = replace
        self.export()
        self.assertIn('更换', self.receipt()['err'])
        self.assertEqual(self.writes[-1], 'usbip_sockfd')

    def test_unplugged_device(self):
        def unplug(*_):
            self.env['device_identity'] = Mock(side_effect=FileNotFoundError('disconnected'))
        self.env['bridge'] = unplug
        self.export()
        self.assertIn('disconnected', self.receipt()['err'])
        self.assertEqual(self.writes[-1], 'usbip_sockfd')

    def test_replaced_before_bind(self):
        self.env['ensure_module'] = lambda _: setattr(self, 'identity', 2)
        self.export()
        self.assertIn('更换', self.receipt()['err'])
        self.assertFalse(self.writes)

    def test_initially_unbound_stays_unbound(self):
        self.driver = ''
        self.export()
        self.check_success('restored')
        self.assertNotIn('rebind', self.writes)
        self.assertEqual(self.driver, '')

    def test_lost_receipt_is_never_success(self):
        self.export()
        self.env['cleanup_results'].clear()
        self.assertNotEqual(self.receipt()['code'], 0)

    def test_external_driver_change(self):
        self.env['bridge'] = lambda *_: setattr(self, 'driver', 'other')
        self.export()
        self.assertNotEqual(self.receipt()['code'], 0)
        self.assertEqual(self.writes[-1], 'usbip_sockfd')

    def test_failed_rollback(self):
        def faulty(filename, value):
            if filename.endswith('/bind'):
                raise OSError('bind failed')
            if filename.endswith('/drivers_probe'):
                raise OSError('rollback failed')
            self.write(filename, value)
        self.env['write_text'] = faulty
        self.export()
        self.assertIn('bind failed', self.receipt()['err'])
        self.assertIn('rollback failed', self.receipt()['err'])

    def test_busy_preexisting_binding(self):
        self.driver = 'usbip-host'
        def busy(*_):
            self.status = '2'
            self.env['time'] = Mock(monotonic=Mock(side_effect=[0, 3]))
        self.env['bridge'] = busy
        self.export(mode='shared')
        self.assertIn('仍在使用', self.receipt()['err'])
        self.assertEqual(self.writes, ['usbip_sockfd'])


if __name__ == '__main__':
    unittest.main()
