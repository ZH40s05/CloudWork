import 'package:flutter/material.dart' show Icons, SwitchListTile;
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:cloudwork_panel/main.dart';

void main() {
  testWidgets('控制面板不改变连接意愿，选服、暂停与开关传入宿主', (t) async {
    t.view.physicalSize = const Size(414, 460);
    t.view.devicePixelRatio = 1;
    addTearDown(t.view.resetPhysicalSize);
    addTearDown(t.view.resetDevicePixelRatio);
    final sent = <dynamic>[];
    final bus = t.binding.defaultBinaryMessenger;
    bus.setMockDecodedMessageHandler(bridge, (m) async {
      sent.add(m);
      return null;
    });
    Future<void> emit(Message data) async {
      await bus.handlePlatformMessage(
        bridge.name,
        bridge.codec.encodeMessage(data),
        (_) {},
      );
      if (data['state'] == 'retrying') {
        await t.pump(); // The retry progress indicator animates continuously.
      } else {
        await t.pumpAndSettle();
      }
    }

    await t.pumpWidget(const CloudWork());
    await t.pumpAndSettle();
    expect(sent.single['action'], 'ready');
    const status = {
      'type': 'status',
      'version': '1.2.3',
      'state': 'offline',
      'foreground': false,
      'cua': true,
      'bound': false,
      'host': '',
    };
    await emit(status);
    expect(find.text('CloudWork'), findsOneWidget);
    expect(find.text('v1.2.3'), findsOneWidget);
    await t.drag(find.text('CloudWork'), const Offset(50, 10));
    expect(sent.last['action'], 'drag');
    final autoUpdate = find.text('自动静默更新');
    Future<void> openMenu({required bool checked}) async {
      await t.tap(find.byTooltip('更多'));
      await t.pumpAndSettle();
      final left = t.getTopLeft(find.text('检查更新')).dx;
      expect(t.getTopLeft(autoUpdate).dx, left);
      expect(t.getTopLeft(find.text('桌面自检')).dx, left);
      final mark = find.byIcon(Icons.check_rounded);
      expect(mark, checked ? findsOneWidget : findsNothing);
      if (checked) {
        expect(t.getCenter(mark).dx, greaterThan(t.getTopRight(autoUpdate).dx));
      }
    }

    await openMenu(checked: false);
    final offPosition = t.getTopLeft(autoUpdate);
    await t.tap(autoUpdate);
    await t.pumpAndSettle();
    expect(sent.last, {'action': 'silentUpdate', 'value': true});
    await emit({...status, 'silentUpdate': true});
    await openMenu(checked: true);
    expect(t.getTopLeft(autoUpdate), offPosition);
    await t.tap(find.byIcon(Icons.check_rounded));
    await t.pumpAndSettle();
    expect(sent.last, {'action': 'silentUpdate', 'value': false});
    await emit(status);
    await openMenu(checked: false);
    final beforeEscape = sent.length;
    await t.sendKeyEvent(LogicalKeyboardKey.escape);
    await t.pumpAndSettle();
    expect(autoUpdate, findsNothing);
    expect(sent.length, beforeEscape);
    await t.tap(find.byTooltip('最小化'));
    await t.pump();
    expect(sent.last['action'], 'minimize');
    await t.tap(find.text('查找服务器'));
    await t.pump();
    expect(sent.last['action'], 'discover');
    const url = 'wss://demo.lan:7576/device';
    await emit({
      'type': 'servers',
      'urls': [url],
      'names': {url: '书房'},
    });
    await t.drag(find.text('服务器'), const Offset(50, 10));
    expect(sent.last['action'], 'drag');
    expect(find.byTooltip('收起到托盘'), findsOneWidget);
    expect(find.textContaining('demo.lan:7576'), findsOneWidget);
    await t.tap(find.text('书房'));
    await t.pumpAndSettle();
    expect(find.text('邀请码'), findsNothing);
    await t.tap(find.text('连接'));
    await t.pump();
    expect(sent.last, {'action': 'connect', 'url': url});
    await emit({...status, 'state': 'online', 'bound': true, 'host': url});
    await emit({
      ...status,
      'state': 'online',
      'bound': true,
      'host': url,
      'serverName': '办公室',
    });
    expect(find.text('办公室'), findsOneWidget);
    expect(find.text('书房'), findsNothing);
    await t.tap(find.text('暂停'));
    expect(sent.last['action'], 'pause');
    await emit({...status, 'state': 'paused', 'bound': true, 'host': url});
    await t.tap(find.text('恢复'));
    expect(sent.last['action'], 'resume');
    expect(find.text('远程访问'), findsNothing);
    expect(find.text('USB 重定向'), findsOneWidget);
    await t.tap(find.text('允许前台操作'));
    expect(sent.last, {
      'action': 'permissions',
      'key': 'foreground',
      'value': true,
    });
    await emit({...status, 'foreground': true});
    await t.tap(find.text('CUA 桌面控制'));
    expect(sent.last, {'action': 'permissions', 'key': 'cua', 'value': false});
    await emit({...status, 'cua': false, 'foreground': true});
    final count = sent.length;
    await t.tap(find.text('允许前台操作'));
    await t.pump();
    expect(sent.length, count);
    await t.tap(find.byTooltip('收起到托盘'));
    await t.pump();
    expect(sent.last['action'], 'hide');
    await emit({'type': 'hidden'});
    expect(sent.where((m) => m['action'] == 'disconnect'), isEmpty);
    await emit({
      ...status,
      'state': 'retrying',
      'bound': true,
      'host': url,
      'history': [
        {'url': 'wss://old.lan:7576/device', 'name': '旧服务器'},
      ],
    });
    await t.tap(find.text('demo.lan'));
    await t.pump();
    await emit({'type': 'servers', 'urls': []});
    expect(find.text('配对历史'), findsOneWidget);
    await t.tap(find.text('删除'));
    await t.pumpAndSettle();
    await t.tap(find.text('删除').last);
    await t.pumpAndSettle();
    expect(sent.last, {
      'action': 'removeHistory',
      'url': 'wss://old.lan:7576/device',
    });
    await emit({...status, 'state': 'online', 'bound': true, 'host': url});
    await t.tap(find.text('移除'));
    await t.pumpAndSettle();
    await t.tap(find.text('移除').last);
    await t.pumpAndSettle();
    expect(sent.last, {'action': 'removePair', 'url': url});
    await emit(status);
    await emit({'type': 'forgot'});
    expect(find.text('选择服务器'), findsOneWidget);
  });

  testWidgets('USB：独立记忆接收选择、总开关关闭时禁用，切换不触发安装', (t) async {
    t.view.physicalSize = const Size(414, 460);
    t.view.devicePixelRatio = 1;
    addTearDown(t.view.resetPhysicalSize);
    addTearDown(t.view.resetDevicePixelRatio);
    final sent = <dynamic>[];
    final bus = t.binding.defaultBinaryMessenger;
    bus.setMockDecodedMessageHandler(bridge, (m) async {
      sent.add(m);
      return null;
    });
    Future<void> emit(Message data) async {
      await bus.handlePlatformMessage(bridge.name, bridge.codec.encodeMessage(data), (_) {});
      await t.pumpAndSettle();
    }
    await t.pumpWidget(const CloudWork());
    await t.pumpAndSettle();
    const base = {
      'type': 'status', 'state': 'online', 'foreground': false, 'cua': true,
      'usb': false, 'usbReceive': false, 'bound': true, 'host': 'wss://demo.lan:7576/device',
    };
    Message state({bool usb = false, bool receive = false}) => {
      ...base,
      'usb': usb, 'usbReceive': receive,
      // Legacy status fields are ignored; the host no longer probes or installs.
      'usbComponents': {'client': false, 'server': false},
      'usbHelper': false, 'usbService': 'stopped',
      'usbSetup': {'state': 'failed', 'text': 'legacy'},
    };
    await emit(state());
    expect(find.text('USB/IP 已就绪'), findsNothing);
    final receiveSwitch = find.widgetWithText(SwitchListTile, '允许接受远端设备');
    await t.tap(find.text('允许接受远端设备'));
    expect(sent.where((m) => m is Map && m['key'] == 'usbReceive'), isEmpty);
    await t.tap(find.text('USB 重定向'));
    expect(sent.last, {'action': 'permissions', 'key': 'usb', 'value': true});
    await emit(state(usb: true));
    await t.tap(find.text('允许接受远端设备'));
    expect(sent.last, {'action': 'permissions', 'key': 'usbReceive', 'value': true});
    await emit(state(usb: true, receive: true));
    expect(t.widget<SwitchListTile>(receiveSwitch).value, isTrue);
    await t.tap(find.text('USB 重定向'));
    expect(sent.last, {'action': 'permissions', 'key': 'usb', 'value': false});
    await emit(state(receive: true));
    final disabled = t.widget<SwitchListTile>(receiveSwitch);
    expect(disabled.value, isFalse);
    expect(disabled.onChanged, isNull);
    await t.tap(find.text('USB 重定向'));
    expect(sent.last, {'action': 'permissions', 'key': 'usb', 'value': true});
    await emit(state(usb: true, receive: true));
    expect(t.widget<SwitchListTile>(receiveSwitch).value, isTrue);
    await t.tap(find.text('允许接受远端设备'));
    expect(sent.last, {'action': 'permissions', 'key': 'usbReceive', 'value': false});
    await emit(state(usb: true));
    expect(sent.where((m) => m is Map && m['type'] == 'usbSetup'), isEmpty);
  });
}
