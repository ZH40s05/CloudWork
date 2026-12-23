import 'package:flutter/material.dart' show Icons, TextField;
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:cloudwork_panel/main.dart';

void main() {
  testWidgets('控制面板不改变连接意愿，选服、暂停与开关传入宿主', (t) async {
    t.binding.platformDispatcher.accessibilityFeaturesTestValue =
        const FakeAccessibilityFeatures(disableAnimations: true);
    addTearDown(
      t.binding.platformDispatcher.clearAccessibilityFeaturesTestValue,
    );
    t.view.physicalSize = const Size(390, 520);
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
    expect(find.byTooltip('  ·  v1.2.3'), findsOneWidget);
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
    expect(find.textContaining('共享资源和网络状态').hitTestable(), findsOneWidget);
    expect(find.text('接收远端 USB 设备').hitTestable(), findsOneWidget);
    await t.tap(find.text('连接并绑定'));
    await t.pumpAndSettle();
    expect(find.text('请输入设备接入密码'), findsOneWidget);
    final field = find.byType(TextField);
    expect(t.widget<TextField>(field).obscureText, isTrue);
    await t.enterText(field, 'test-password');
    await emit({'type': 'hidden'});
    expect(t.widget<TextField>(field).controller!.text, isEmpty);
    await t.enterText(field, 'test-password');
    await t.tap(find.text('临时协助'));
    await t.pumpAndSettle();
    await t.tap(find.text('长期绑定'));
    await t.pumpAndSettle();
    expect(t.widget<TextField>(field).controller!.text, isEmpty);
    await t.enterText(field, 'test-password');
    await t.testTextInput.receiveAction(TextInputAction.done);
    await t.pump();
    expect(sent.last, {
      'action': 'connect',
      'url': url,
      'password': 'test-password',
    });
    expect(t.widget<TextField>(field).controller!.text, isEmpty);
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
    await t.tap(find.text('暂停控制'));
    expect(sent.last['action'], 'pause');
    await emit({...status, 'state': 'paused', 'bound': true, 'host': url});
    await t.tap(find.text('恢复控制'));
    expect(sent.last['action'], 'resume');
    expect(find.text('远程访问'), findsNothing);
    expect(find.text('USB 重定向'), findsOneWidget);
    await t.tap(find.text('完整控制'));
    expect(sent.last, {
      'action': 'permissions',
      'key': 'mode',
      'value': 'full',
    });
    await emit({...status, 'foreground': true});
    await t.tap(find.text('仅终端'));
    expect(sent.last, {
      'action': 'permissions',
      'key': 'mode',
      'value': 'terminal',
    });
    await emit({...status, 'cua': false, 'foreground': true});
    expect(find.textContaining('仅执行终端'), findsOneWidget);
    await t.tap(find.text('后台控制'));
    expect(sent.last, {
      'action': 'permissions',
      'key': 'mode',
      'value': 'background',
    });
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

  testWidgets('USB：共享与接收均可独立开关，切换不触发安装', (t) async {
    t.binding.platformDispatcher.accessibilityFeaturesTestValue =
        const FakeAccessibilityFeatures(disableAnimations: true);
    addTearDown(
      t.binding.platformDispatcher.clearAccessibilityFeaturesTestValue,
    );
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
      await t.pumpAndSettle();
    }

    await t.pumpWidget(const CloudWork());
    await t.pumpAndSettle();
    const base = {
      'type': 'status',
      'state': 'online',
      'foreground': false,
      'cua': true,
      'usb': false,
      'usbReceive': false,
      'bound': true,
      'host': 'wss://demo.lan:7576/device',
    };
    Message state({bool usb = false, bool receive = false}) => {
      ...base,
      'usb': usb, 'usbReceive': receive,
      // Legacy status fields are ignored; the host no longer probes or installs.
      'usbComponents': {'client': false, 'server': false},
      'usbHelper': false, 'usbService': 'stopped',
      'usbSetup': {'state': 'failed', 'text': 'legacy'},
    };
    for (final (share, receive) in [
      (false, false),
      (true, false),
      (false, true),
      (true, true),
    ]) {
      await emit(state(usb: share, receive: receive));
      await t.tap(find.text('接收远端 USB 设备'));
      expect(sent.last, {
        'action': 'permissions',
        'key': 'usbReceive',
        'value': !receive,
      });
      await emit(state(usb: share, receive: receive));
      await t.tap(find.text('共享本地 USB 设备'));
      expect(sent.last, {
        'action': 'permissions',
        'key': 'usb',
        'value': !share,
      });
    }
    await emit({...state(receive: true), 'usbReady': false});
    await t.tap(find.textContaining('检查 USB 组件'));
    expect(sent.last, {'action': 'checkUsb'});
    await emit({...state(), 'ssh': false});
    final locked = sent.length;
    await t.tap(find.text('完整控制'));
    await t.pump();
    expect(sent.length, locked);
    await t.tap(find.text('确认旧授权'));
    await t.pumpAndSettle();
    await t.tap(find.text('我信任此服务器'));
    await t.pumpAndSettle();
    expect(sent.last, {'action': 'acceptTrust'});

    expect(sent.where((m) => m is Map && m['type'] == 'usbSetup'), isEmpty);
  });
  testWidgets('临时协助不改原配对、取消与结束可用，过期或已使用的协助码不再显示', (t) async {
    t.binding.platformDispatcher.accessibilityFeaturesTestValue =
        const FakeAccessibilityFeatures(disableAnimations: true);
    addTearDown(
      t.binding.platformDispatcher.clearAccessibilityFeaturesTestValue,
    );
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
      await t.pumpAndSettle();
    }

    const old = 'wss://old.lan:7576/device';
    const url = 'wss://new.lan:7576/device';
    const base = {
      'type': 'status',
      'state': 'offline',
      'bound': true,
      'host': old,
      'version': '1.2.3',
    };
    await t.pumpWidget(const CloudWork());
    await emit(base);
    await t.tap(find.text('临时协助'));
    await t.pumpAndSettle();
    await t.tap(find.text('old.lan'));
    await t.pump();
    await emit({
      'type': 'servers',
      'urls': [url],
    });
    await t.tap(find.text('new.lan'));
    await t.pumpAndSettle();
    expect(sent.where((m) => m['action'] == 'switch'), isEmpty);
    final count = sent.length;
    await t.tap(find.text('仅终端'));
    await t.pumpAndSettle();
    await t.tap(find.text('接收远端 USB 设备'));
    await t.pumpAndSettle();
    expect(sent.length, count);
    expect(find.textContaining('按需查看进程').hitTestable(), findsOneWidget);
    await t.tap(find.text('生成协助码'));
    await t.pump();
    expect(sent.last, {
      'action': 'connect',
      'temporary': true,
      'url': url,
      'mode': 'terminal',
      'usb': false,
      'usbReceive': true,
    });
    final session = {
      ...base,
      'host': url,
      'bound': false,
      'temporary': true,
      'cua': true,
      'foreground': true,
      'state': 'waiting',
      'pin': '001234',
    };
    await emit({
      ...session,
      'expiresAt': DateTime.now().millisecondsSinceEpoch - 1,
    });
    expect(find.text('001 234'), findsNothing);
    await emit({
      ...session,
      'expiresAt': DateTime.now().millisecondsSinceEpoch + 60000,
    });
    expect(find.text('001 234'), findsOneWidget);
    await t.tap(find.text('取消协助'));
    expect(sent.last, {'action': 'disconnect'});
    await emit(base);
    expect(find.text('old.lan'), findsOneWidget);
    await emit({...session, 'state': 'online'});
    expect(find.text('001 234'), findsNothing);
    await t.tap(find.text('后台控制'));
    expect(sent.last, {
      'action': 'permissions',
      'key': 'mode',
      'value': 'background',
    });
    await emit({...session, 'state': 'paused', 'foreground': false});
    await t.tap(find.text('结束协助'));
    expect(sent.last, {'action': 'disconnect'});
    await emit(base);
    expect(find.text('old.lan'), findsOneWidget);
    await t.tap(find.text('连接'));
    expect(sent.last, {'action': 'connect', 'url': old});
  });
  testWidgets('主屏幕连接后可按需观看，仅显示状态，没有授权开关', (t) async {
    t.view.devicePixelRatio = 1;
    t.view.physicalSize = const Size(380, 420);
    addTearDown(t.view.resetPhysicalSize);
    addTearDown(t.view.resetDevicePixelRatio);
    final sent = <dynamic>[];
    final bus = t.binding.defaultBinaryMessenger;
    bus.setMockDecodedMessageHandler(bridge, (m) async {
      sent.add(m);
      return null;
    });
    await t.pumpWidget(const CloudWork());
    const url = 'wss://preview.lan:7576/device';
    Future<void> emit({
      String state = 'online',
      bool guest = false,
      int viewers = 0,
      bool supported = true,
      bool ssh = true,
    }) async {
      await bus.handlePlatformMessage(
        bridge.name,
        bridge.codec.encodeMessage({
          'type': 'status',
          'state': state,
          'host': url,
          'bound': !guest,
          'temporary': guest,
          'cua': false,
          'ssh': ssh,
          'preview': {
            'supported': supported,
            'viewers': viewers,
          },
        }),
        (_) {},
      );
      await t.pumpAndSettle();
    }

    final ready = find.text('主屏幕可按需观看');
    await emit(supported: false);
    expect(ready, findsNothing);
    await emit(ssh: false);
    expect(ready, findsNothing);
    await emit();
    expect(ready, findsOneWidget);
    expect(find.text('允许画面预览'), findsNothing);
    await emit(guest: true, viewers: 2);
    expect(find.text('屏幕共享中 · 2 人观看'), findsOneWidget);
    expect(sent.where((m) => m['action'] == 'preview'), isEmpty);
    await emit(state: 'paused', guest: true);
    expect(find.textContaining('观看'), findsNothing);
    expect(t.takeException(), isNull);
  });
  testWidgets('暗色桌面布局、忽略脉冲、隐藏停帧和恢复', (t) async {
    t.binding.platformDispatcher.platformBrightnessTestValue = Brightness.dark;
    addTearDown(t.binding.platformDispatcher.clearPlatformBrightnessTestValue);
    t.view.physicalSize = const Size(414, 460);
    t.view.devicePixelRatio = 1;
    addTearDown(t.view.resetPhysicalSize);
    addTearDown(t.view.resetDevicePixelRatio);
    final bus = t.binding.defaultBinaryMessenger;
    bus.setMockDecodedMessageHandler(bridge, (m) async => null);
    Future<void> emit(Message m) async {
      await bus.handlePlatformMessage(
        bridge.name,
        bridge.codec.encodeMessage(m),
        (_) {},
      );
      await t.pump();
      await t.pump(const Duration(milliseconds: 420));
    }

    await t.pumpWidget(const CloudWork());
    await emit({'type': 'info', 'machine': 'A Windows device'});
    await emit({
      'type': 'status',
      'state': 'online',
      'bound': true,
      'host': 'wss://demo.lan:7576/device',
    });
    await t.pumpAndSettle();
    expect(t.getCenter(find.text('桌面控制')).dy, closeTo(152, 1));
    expect(t.getCenter(find.text('完整控制')).dy, closeTo(188, 1));
    expect(t.getCenter(find.text('共享本地 USB 设备')).dy, closeTo(295, 1));
    expect(t.getCenter(find.text('断开连接')).dy, closeTo(410, 1));
    await emit({'type': 'pulse'});
    expect(t.binding.hasScheduledFrame, isFalse);
    await emit({'type': 'visibility', 'visible': false});
    await emit({'type': 'pulse'});
    expect(t.binding.hasScheduledFrame, isFalse);
    await emit({'type': 'visibility', 'visible': true});
    expect(t.binding.hasScheduledFrame, isFalse);
    await emit({
      'type': 'status',
      'state': 'paused',
      'bound': true,
      'host': 'wss://demo.lan:7576/device',
    });
    await t.pumpAndSettle();
    expect(find.text('恢复控制'), findsOneWidget);
  });
  testWidgets('窗口缩放保持连接和手动输入，双击与按钮由宿主确认最大化', (t) async {
    t.view.devicePixelRatio = 1;
    t.view.physicalSize = const Size(440, 500);
    addTearDown(t.view.resetPhysicalSize);
    addTearDown(t.view.resetDevicePixelRatio);
    final sent = <dynamic>[];
    final bus = t.binding.defaultBinaryMessenger;
    bus.setMockDecodedMessageHandler(bridge, (m) async {
      sent.add(m);
      return null;
    });
    Future<void> emit(Message m) async {
      await bus.handlePlatformMessage(
        bridge.name,
        bridge.codec.encodeMessage(m),
        (_) {},
      );
      await t.pumpAndSettle();
    }

    Future<void> resize(Size size) async {
      t.view.physicalSize = size;
      await t.pumpAndSettle();
      expect(t.takeException(), isNull);
      final button = find.byTooltip('最大化').evaluate().isNotEmpty
          ? find.byTooltip('最大化')
          : find.byTooltip('还原');
      expect(t.getCenter(button), Offset(size.width - 62, 26));
    }

    await t.pumpWidget(const CloudWork());
    const url = 'wss://demo.lan:7576/device';
    await emit({
      'type': 'status',
      'state': 'online',
      'host': url,
      'bound': true,
      'serverName': '一台主机',
    });
    await resize(const Size(380, 420));
    expect(find.text('暂停控制').hitTestable(), findsOneWidget);
    expect(find.text('断开连接').hitTestable(), findsOneWidget);
    await t.tap(find.byTooltip('最大化'));
    expect(sent.last, {'action': 'maximize'});
    expect(find.byTooltip('还原'), findsNothing);
    await emit({'type': 'window', 'maximized': true});
    await resize(const Size(1920, 1080));
    expect(t.getTopLeft(find.text('一台主机')).dx, greaterThan(650));
    expect(t.getTopLeft(find.text('一台主机')).dy, greaterThan(200));
    expect(t.getBottomRight(find.text('断开连接')).dy, lessThan(850));
    await t.tap(find.byTooltip('还原'));
    await emit({'type': 'window', 'maximized': false});
    await resize(const Size(440, 500));
    await t.tap(find.text('CloudWork'));
    await t.pump(const Duration(milliseconds: 70));
    await t.tap(find.text('CloudWork'));
    await t.pumpAndSettle();
    expect(sent.map((e) => e['action']), [
      'ready',
      'maximize',
      'maximize',
      'maximize',
    ]);
    await t.tap(find.text('一台主机'));
    await t
        .pump(); // Discovery keeps the progress bar running until servers arrive.
    await emit({
      'type': 'servers',
      'urls': [for (int i = 0; i < 20; i++) 'wss://test-$i.lan:7576/device'],
    });
    await resize(const Size(380, 420));
    expect(find.text('添加').hitTestable(), findsOneWidget);
    await t.enterText(find.byType(TextField), 'manual.lan');
    await t.tap(find.byTooltip('最大化'));
    expect(sent.last, {'action': 'maximize'});
    await resize(const Size(900, 640));
    expect(find.text('manual.lan'), findsOneWidget);
    expect(sent.map((e) => e['action']), isNot(contains('disconnect')));
  });
}
