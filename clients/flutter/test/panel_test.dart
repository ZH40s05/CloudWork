import 'dart:io';

import 'package:flutter/material.dart' show IconButton, SizedBox, SwitchListTile, TextField;
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:cloudwork_panel/main.dart';

void main() {
  group('新手引导', () {
    late Directory home;
    final sent = <Message>[];
    const fresh = <String, dynamic>{
      'type': 'status',
      'state': 'offline',
      'bound': false,
      'history': [],
    };

    setUp(() {
      home = Directory.systemTemp.createTempSync('cloudwork-guide-');
      sent.clear();
    });
    tearDown(() => home.deleteSync(recursive: true));

    Future<void> emit(WidgetTester t, Message data) async {
      await t.binding.defaultBinaryMessenger.handlePlatformMessage(
        bridge.name,
        bridge.codec.encodeMessage(data),
        (_) {},
      );
      await t.pumpAndSettle();
    }

    Future<void> open(WidgetTester t, [Message status = fresh]) async {
      // Recreate the entire panel, retaining only the local channel directory.
      await t.pumpWidget(const SizedBox.shrink());
      t.binding.defaultBinaryMessenger.setMockDecodedMessageHandler(bridge, (
        m,
      ) async {
        sent.add(Message.from(m));
        return null;
      });
      await t.pumpWidget(CloudWork(localAppData: home.path));
      await emit(t, status);
    }

    Future<void> tap(WidgetTester t, String text) async {
      await t.tap(find.text(text));
      await t.pumpAndSettle();
    }

    testWidgets('首次引导可前后翻页，收起不算完成，重看不触发连接或改变授权', (t) async {
      t.view.physicalSize = const Size(378, 418);
      t.view.devicePixelRatio = 1;
      addTearDown(t.view.resetPhysicalSize);
      addTearDown(t.view.resetDevicePixelRatio);
      await open(t);
      expect(find.text('添加服务器'), findsOneWidget);
      expect(find.textContaining('手动添加'), findsOneWidget);
      expect(find.byType(TextField), findsNothing);
      expect(sent.map((m) => m['action']), ['ready', 'browser']);
      expect(sent.last['op'], 'status');
      sent.clear();
      await tap(t, '下一步');
      await emit(t, {'type': 'hidden'});
      await emit(t, {'type': 'visibility', 'visible': false});
      await emit(t, {'type': 'visibility', 'visible': true});
      await emit(t, fresh);
      expect(find.text('核对服务器身份'), findsOneWidget);
      expect(find.textContaining('核对并信任'), findsOneWidget);
      await tap(t, '上一步');
      expect(find.text('1 / 4'), findsOneWidget);
      await tap(t, '下一步');
      await tap(t, '下一步');
      expect(find.textContaining('长期绑定'), findsOneWidget);
      expect(find.textContaining('临时协助'), findsOneWidget);
      await tap(t, '下一步');
      expect(find.textContaining('仅终端'), findsOneWidget);
      expect(find.textContaining('暂停控制'), findsOneWidget);
      expect(sent, isEmpty);
      expect(home.listSync(), isEmpty);
      await tap(t, '完成');
      expect(sent.single, {'action': 'discover'});
      expect(find.text('服务器'), findsOneWidget);
      expect(
        File.fromUri(
          home.uri.resolve('CloudWork/data/guide-seen'),
        ).lengthSync(),
        0,
      );
      await open(t);
      await emit(t, {'type': 'servers', 'urls': []});
      expect(find.text('手动添加'), findsOneWidget);
      sent.clear();
      await t.tap(find.byTooltip('设置'));
      await t.pumpAndSettle();
      await tap(t, '新手引导');
      expect(find.text('添加服务器'), findsOneWidget);
      for (var i = 0; i < 3; i++) {
        await tap(t, '下一步');
      }
      await tap(t, '返回设置');
      expect(find.text('设置'), findsOneWidget);
      expect(sent, isEmpty);
    });

    testWidgets('普通版跳过不影响 Dev，Dev 仅展示长期绑定，两者各自记住选择', (t) async {
      t.binding.platformDispatcher.platformBrightnessTestValue =
          Brightness.dark;
      addTearDown(
        t.binding.platformDispatcher.clearPlatformBrightnessTestValue,
      );
      t.binding.platformDispatcher.accessibilityFeaturesTestValue =
          const FakeAccessibilityFeatures(disableAnimations: true);
      addTearDown(
        t.binding.platformDispatcher.clearAccessibilityFeaturesTestValue,
      );
      await open(t);
      await tap(t, '跳过');
      await open(t);
      expect(find.text('跳过'), findsNothing);
      const dev = {...fresh, 'dev': true};
      await open(t, dev);
      expect(find.text('Dev 新手引导'), findsOneWidget);
      await tap(t, '下一步');
      await tap(t, '下一步');
      expect(find.textContaining('临时协助'), findsNothing);
      expect(find.textContaining('Dev 只支持长期绑定'), findsOneWidget);
      await tap(t, '跳过');
      await open(t, dev);
      await emit(t, {'type': 'servers', 'urls': []});
      expect(find.text('CloudWork Dev'), findsOneWidget);
      expect(
        File.fromUri(
          home.uri.resolve('CloudWorkDev/data/guide-seen'),
        ).lengthSync(),
        0,
      );
    });

    testWidgets('本地标记不可写时不阻断连接入口', (t) async {
      File.fromUri(home.uri.resolve('CloudWork')).createSync();
      await open(t);
      await tap(t, '跳过');
      await emit(t, {'type': 'servers', 'urls': []});
      expect(find.textContaining('未能保存引导进度'), findsOneWidget);
      expect(find.text('手动添加'), findsOneWidget);
    });

    testWidgets('有历史、已配对、会话中的用户不被打断，手动查看后可返回会话', (t) async {
      const host = 'wss://sample.lan:7576/device';
      await open(t, {
        ...fresh,
        'history': [
          {'name': '办公室', 'url': host},
        ],
      });
      expect(find.text('已保存'), findsOneWidget);
      await open(t, {...fresh, 'bound': true, 'host': host});
      expect(find.text('已配对'), findsOneWidget);
      const session = {
        'type': 'status',
        'state': 'online',
        'host': host,
        'temporary': true,
      };
      await open(t, session);
      expect(find.text('结束协助'), findsOneWidget);
      sent.clear();
      await t.tap(find.byTooltip('设置'));
      await t.pumpAndSettle();
      await tap(t, '新手引导');
      await emit(t, session);
      expect(find.text('添加服务器'), findsOneWidget);
      await t.sendKeyEvent(LogicalKeyboardKey.escape);
      await t.pumpAndSettle();
      expect(find.text('设置'), findsOneWidget);
      await t.tap(find.byTooltip('返回'));
      await t.pumpAndSettle();
      expect(find.text('暂停控制'), findsOneWidget);
      expect(home.listSync(), isEmpty);
      expect(sent, isEmpty);
    });
  });

  testWidgets('长期控制：主开关首次引导，配置后直连启停，断线仍可撤回', (t) async {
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

    const online = {
      'type': 'status',
      'state': 'online',
      'host': 'wss://sample.lan:7576/device',
      'bound': true,
      'cua': false,
      'preview': {'supported': true},
    };
    const ext = {
      'type': 'browser',
      'target': 'edge',
      'enabled': false,
      'ready': false,
      'help': 'edge://extensions/',
      'path': '/app/extension',
      'selected': 'B',
      'profiles': [
        {'id': 'B', 'name': 'Edge · B'},
      ],
    };
    final toggle = find.text('操作浏览器');
    await t.pumpWidget(const CloudWork());
    await emit(online);
    expect(sent.last, {'action': 'browser', 'op': 'status'});
    await emit({
      'type': 'browser',
      'target': '',
      'enabled': false,
      'profiles': [],
    });
    expect(toggle.hitTestable(), findsOneWidget);
    expect(find.text('接收远端 USB 设备').hitTestable(), findsOneWidget);
    await t.tap(toggle);
    await t.pumpAndSettle();
    expect(find.text('准备安装'), findsOneWidget);
    expect(
      sent.where((m) => m['op'] == 'enable' || m['op'] == 'install'),
      isEmpty,
    );
    await emit(ext);
    await t.tap(find.byTooltip('返回'));
    await t.pumpAndSettle();
    expect(find.text('暂停控制'), findsOneWidget);
    expect(find.text('Edge · 已连接'), findsOneWidget);
    await t.tap(toggle);
    await t.pumpAndSettle();
    expect(sent.last, {'action': 'browser', 'op': 'enable', 'value': true});
    await emit({...ext, 'enabled': true, 'ready': true});
    await t.tap(find.text('Edge · 已连接'));
    await t.pumpAndSettle();
    expect(find.text('Edge · B'), findsOneWidget);
    expect(sent.where((m) => m['op'] == 'enable').length, 1);
    await t.sendKeyEvent(LogicalKeyboardKey.escape);
    await t.pumpAndSettle();
    await emit({...online, 'state': 'paused'});
    expect(find.text('Edge · 已暂停'), findsOneWidget);
    await emit({...ext, 'enabled': true, 'profiles': []});
    expect(find.text('Edge · 等待连接'), findsOneWidget);
    await t.tap(toggle);
    expect(sent.last, {'action': 'browser', 'op': 'enable', 'value': false});
    await emit(ext);
    expect(sent.where((m) => m['action'] == 'permissions'), isEmpty);
    await emit({...online, 'temporary': true});
    expect(toggle, findsNothing);
    await emit({...online, 'dev': true});
    expect(toggle.hitTestable(), findsOneWidget);
    expect(find.text('USB 重定向'), findsNothing);
    expect(t.takeException(), isNull);
  });

  testWidgets('浏览器设置：先选目标再准备，安装不自动授予控制', (t) async {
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
    await emit({'type': 'status', 'state': 'offline', 'host': '', 'dev': true});
    await t.tap(find.byTooltip('设置'));
    await t.pumpAndSettle();
    await t.tap(find.text('浏览器扩展'));
    await t.pumpAndSettle();
    expect(sent.last, {'action': 'browser', 'op': 'status'});
    await t.tap(find.text('Google Chrome').last);
    await t.pumpAndSettle();
    await t.tap(find.text('Microsoft Edge').last);
    await t.pumpAndSettle();
    await t.tap(find.text('准备安装'));
    expect(sent.last, {'action': 'browser', 'op': 'install', 'target': 'edge'});
    await emit({
      'type': 'browser',
      'target': 'edge',
      'enabled': false,
      'ready': false,
      'path': '/extension',
      'help': 'edge://extensions/',
    });
    expect(find.text('Microsoft Edge · 等待扩展连接'), findsOneWidget);
    await t.tap(find.text('允许 Agent 操作浏览器'));
    await t.pumpAndSettle();
    expect(sent.last, {'action': 'browser', 'op': 'enable', 'value': true});
    await emit({
      'type': 'browser',
      'target': 'edge',
      'enabled': true,
      'ready': true,
      'path': '/extension',
      'help': 'edge://extensions/',
      'selected': 'A',
      'profiles': [
        {'id': 'A', 'name': 'Edge · A'},
      ],
    });
    expect(find.text('Edge · A'), findsOneWidget);
  });

  testWidgets('Unix 桌面：登录启动、授权提示和未启用组件', (t) async {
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
    await emit({
      'type': 'info',
      'machine': 'Tux',
      'portable': true,
      'usbAvailable': false,
      'canUpdate': false,
    });
    await emit({
      'type': 'status',
      'state': 'online',
      'host': 'wss://example.com',
      'bound': true,
    });
    expect(find.text('共享本地 USB 设备'), findsNothing);
    await emit({
      'type': 'accessPrompt',
      'label': '完整控制',
      'requestId': 'prompt1',
      'host': 'example.com',
      'reason': '协助',
    });
    await t.tap(find.text('拒绝'));
    await t.pumpAndSettle();
    expect(sent.last, {
      'action': 'accessDecision',
      'requestId': 'prompt1',
      'allow': false,
    });
    await t.tap(find.byTooltip('设置'));
    await t.pumpAndSettle();
    expect(find.text('自动静默更新'), findsNothing);
    expect(find.text('退出 CloudWork'), findsOneWidget);
    await t.tap(find.text('登录时启动'));
    expect(sent.last, {'action': 'login', 'value': true});
  });

  testWidgets('Dev 显示独立构建，不提供普通版升级和 USB 维护', (t) async {
    final bus = t.binding.defaultBinaryMessenger;
    bus.setMockDecodedMessageHandler(bridge, (_) async => null);
    await t.pumpWidget(const CloudWork());
    await bus.handlePlatformMessage(
      bridge.name,
      bridge.codec.encodeMessage({
        'type': 'status',
        'dev': true,
        'devBuild': 'dev-test',
        'version': '1.2.3',
        'state': 'offline',
        'bound': false,
        'host': '',
      }),
      (_) {},
    );
    await t.pumpAndSettle();
    expect(find.text('CloudWork Dev'), findsOneWidget);
    await t.tap(find.byTooltip('设置'));
    await t.pumpAndSettle();
    expect(find.textContaining('dev-test'), findsOneWidget);
    expect(find.text('自动静默更新'), findsNothing);
    expect(find.text('检查更新'), findsNothing);
    expect(find.text('检查 USB 组件'), findsNothing);
    expect(find.text('允许 AI 申请更多权限'), findsOneWidget);
  });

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
    expect(sent.map((m) => m['action']), contains('discover'));
    expect(autoUpdate, findsNothing);
    expect(find.byType(TextField), findsNothing);
    expect(find.text('后台控制'), findsNothing);
    await t.tap(find.byTooltip('设置'));
    await t.pumpAndSettle();
    final offPosition = t.getTopLeft(autoUpdate);
    await t.tap(autoUpdate);
    await t.pumpAndSettle();
    expect(sent.last, {'action': 'silentUpdate', 'value': true});
    await emit({...status, 'silentUpdate': true});
    expect(t.getTopLeft(autoUpdate), offPosition);
    await t.tap(autoUpdate);
    await t.pumpAndSettle();
    expect(sent.last, {'action': 'silentUpdate', 'value': false});
    await emit(status);
    final ask = find.text('允许 AI 申请更多权限');
    await t.ensureVisible(ask);
    await t.tap(ask);
    await t.pumpAndSettle();
    expect(sent.last, {'action': 'allowAccessRequests', 'value': false});
    await emit({...status, 'allowAccessRequests': false});
    final requestSwitch = find.ancestor(
      of: ask,
      matching: find.byType(SwitchListTile),
    );
    expect(t.widget<SwitchListTile>(requestSwitch).value, isFalse);
    await t.tap(ask);
    expect(sent.last, {'action': 'allowAccessRequests', 'value': true});
    final beforeEscape = sent.length;
    await t.sendKeyEvent(LogicalKeyboardKey.escape);
    await t.pumpAndSettle();
    expect(autoUpdate, findsNothing);
    expect(sent.length, beforeEscape);
    await t.tap(find.byTooltip('最小化'));
    await t.pump();
    expect(sent.last['action'], 'minimize');
    const url = 'wss://demo.lan:7576/device';
    await emit({
      'type': 'servers',
      'urls': [url],
      'names': {url: '书房'},
    });
    expect(sent.last['action'], 'probe');
    final rowId = sent.last['requestId'];
    await emit({
      'type': 'probeResult',
      'requestId': rowId,
      'url': url,
      'state': 'ready',
    });
    expect(find.text('可用'), findsOneWidget);
    expect(find.byTooltip('收起到托盘'), findsOneWidget);
    expect(find.textContaining('demo.lan:7576'), findsOneWidget);
    await t.tap(find.text('书房'));
    await t.pumpAndSettle();
    expect(sent.last['action'], 'probe');
    expect(sent.last['requestId'], isNot(rowId));
    await emit({
      'type': 'probeResult',
      'requestId': sent.last['requestId'],
      'url': url,
      'state': 'ready',
      'ticket': 'ticket',
    });
    expect(find.byType(TextField), findsNothing);
    await t.tap(find.text('保存到首页'));
    expect(sent.last['action'], 'saveServer');
    await emit({
      'type': 'serverSaved',
      'requestId': sent.last['requestId'],
      'url': url,
      'name': '书房',
      'state': 'ready',
    });
    expect(find.byType(TextField), findsNothing);
    await t.tap(find.text('书房'));
    await emit({
      'type': 'probeResult',
      'requestId': sent.last['requestId'],
      'url': url,
      'state': 'ready',
    });
    expect(find.text('邀请码'), findsNothing);
    expect(find.textContaining('共享资源和网络状态'), findsNothing);
    expect(find.text('接收远端 USB 设备').hitTestable(), findsOneWidget);
    await t.tap(find.text('连接并绑定'));
    await t.pumpAndSettle();
    expect(find.text('请输入设备接入密码'), findsOneWidget);
    final field = find.byType(TextField);
    expect(t.widget<TextField>(field).obscureText, isTrue);
    await t.enterText(field, 'test-password');
    await emit({'type': 'visibility', 'visible': false});
    await emit({'type': 'visibility', 'visible': true});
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
    final online = {...status, 'state': 'online', 'bound': true, 'host': url};
    await emit({...online, 'foreground': true});
    await t.tap(find.text('仅终端'));
    expect(sent.last, {
      'action': 'permissions',
      'key': 'mode',
      'value': 'terminal',
    });
    await emit({...online, 'cua': false, 'foreground': true});
    expect(find.textContaining('可执行终端命令并查看主屏'), findsNothing);
    await t.tap(find.text('后台控制'));
    expect(sent.last, {
      'action': 'permissions',
      'key': 'mode',
      'value': 'background',
    });
    await emit(online);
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
    expect(find.text('已保存'), findsOneWidget);
    await t.tap(find.byTooltip('删除'));
    await t.pumpAndSettle();
    expect(find.text('删除已保存的地址？'), findsOneWidget);
    expect(find.text('wss://old.lan:7576/device'), findsOneWidget);
    await t.tap(find.text('删除').last);
    await t.pumpAndSettle();
    expect(sent.last, {
      'action': 'removeHistory',
      'url': 'wss://old.lan:7576/device',
    });
    await emit({...status, 'state': 'online', 'bound': true, 'host': url});
    await t.tap(find.byTooltip('移除'));
    await t.pumpAndSettle();
    expect(find.text('断开并移除配对？'), findsOneWidget);
    await t.tap(find.text('移除').last);
    await t.pumpAndSettle();
    expect(sent.last, {'action': 'removePair', 'url': url});
    await emit(status);
    await emit({'type': 'forgot'});
    expect(find.text('服务器'), findsOneWidget);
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
    await t.tap(find.byTooltip('重新安装 USB 接收主控'));
    expect(sent.last, {'action': 'retryReceiver'});
    await emit({'type': 'usbMaintenance', 'issue': 'USB 组件版本不匹配'});
    final repair = find.byTooltip('USB 组件版本不匹配 · 重新安装 USB 组件');
    expect(find.byTooltip('重新安装 USB 接收主控'), findsNothing);
    await t.tap(repair);
    expect(sent.last, {'action': 'retryUsb'});
    await emit({'type': 'usbMaintenance', 'issue': 'USB 组件版本不匹配', 'busy': true});
    expect(t.widget<IconButton>(find.ancestor(of: repair, matching: find.byType(IconButton))).onPressed, isNull);
    await emit({'type': 'usbMaintenance', 'issue': ''});
    await emit({...state(), 'receiverFailed': true});
    expect(find.byTooltip('重新安装 USB 接收主控'), findsOneWidget);
    await emit(state());
    expect(repair, findsNothing);
    expect(find.byTooltip('重新安装 USB 接收主控'), findsNothing);
    await emit({...state(), 'ssh': false});
    final locked = sent.length;
    await t.tap(find.text('完整控制'));
    await t.pump();
    expect(sent.length, locked);
    await t.tap(find.text('确认旧授权'));
    await t.pumpAndSettle();
    await t.tap(find.text('启用'));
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
      'history': [
        {'url': url, 'name': ''},
      ],
    };
    await t.pumpWidget(const CloudWork());
    await emit(base);
    await emit({
      'type': 'servers',
      'urls': [url],
    });
    await t.tap(find.text('new.lan'));
    await t.pumpAndSettle();
    await emit({
      'type': 'probeResult',
      'requestId': sent.last['requestId'],
      'url': url,
      'state': 'ready',
    });
    await t.tap(find.text('临时协助'));
    await t.pumpAndSettle();
    expect(sent.where((m) => m['action'] == 'switch'), isEmpty);
    final count = sent.length;
    await t.tap(find.text('仅终端'));
    await t.pumpAndSettle();
    await t.tap(find.text('接收远端 USB 设备'));
    await t.pumpAndSettle();
    expect(sent.length, count);
    expect(find.text('生成协助码').hitTestable(), findsOneWidget);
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
    await t.tap(find.text('old.lan'));
    await emit({
      'type': 'probeResult',
      'requestId': sent.last['requestId'],
      'url': old,
      'state': 'incompatible',
    });
    await t.tap(find.text('前往授权'));
    await t.pumpAndSettle();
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
          'preview': {'supported': supported, 'viewers': viewers},
        }),
        (_) {},
      );
      await t.pumpAndSettle();
    }

    final ready = find.text('屏幕预览就绪');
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
    await bus.handlePlatformMessage(
      bridge.name,
      bridge.codec.encodeMessage({
        'type': 'status',
        'state': 'online',
        'bound': true,
        'host': url,
        'cua': false,
        'ssh': true,
        'usbCleanupIssues': 1,
        'preview': {'supported': true, 'viewers': 0},
      }),
      (_) {},
    );
    await t.pumpAndSettle();
    expect(find.textContaining('USB 归还未确认'), findsOneWidget);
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
    expect(t.getCenter(find.text('共享本地 USB 设备')).dy, closeTo(284, 1));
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
      'browser',
      'maximize',
      'maximize',
      'maximize',
    ]);
    await t.tap(find.text('一台主机'));
    await t.pump();
    await emit({
      'type': 'servers',
      'urls': [for (int i = 0; i < 20; i++) 'wss://test-$i.lan:7576/device'],
    });
    await resize(const Size(380, 420));
    expect(find.text('手动添加').hitTestable(), findsOneWidget);
    await t.tap(find.text('手动添加'));
    await t.pumpAndSettle();
    await t.enterText(find.byType(TextField), 'manual.lan');
    await t.tap(find.byTooltip('最大化'));
    expect(sent.last, {'action': 'maximize'});
    await resize(const Size(900, 640));
    expect(find.text('manual.lan'), findsOneWidget);
    expect(sent.map((e) => e['action']), isNot(contains('disconnect')));
  });

  testWidgets('窄窗口首屏、回车纠错、取消与超时保持输入，验证中不发送任何凭据', (t) async {
    t.binding.platformDispatcher.accessibilityFeaturesTestValue =
        const FakeAccessibilityFeatures(disableAnimations: true);
    addTearDown(
      t.binding.platformDispatcher.clearAccessibilityFeaturesTestValue,
    );
    t.view.physicalSize = const Size(378, 418);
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
    await emit({'type': 'status', 'state': 'offline'});
    await emit({'type': 'servers', 'urls': []});
    expect(find.text('手动添加').hitTestable(), findsOneWidget);
    await t.tap(find.text('手动添加'));
    await t.pumpAndSettle();
    final field = find.byType(TextField);
    await t.enterText(field, 'user@host');
    await t.testTextInput.receiveAction(TextInputAction.next);
    await t.pumpAndSettle();
    expect(find.textContaining('不要包含账号'), findsOneWidget);
    expect(sent.where((m) => m['action'] == 'probe'), isEmpty);
    await t.tap(find.byTooltip('清空地址'));
    await t.pumpAndSettle();
    await t.enterText(field, 'lab.internal');
    await t.testTextInput.receiveAction(TextInputAction.next);
    await t.pumpAndSettle();
    final id = sent.last['requestId'];
    expect(sent.last['url'], 'lab.internal');
    await t.tap(find.text('取消检查'));
    await t.pumpAndSettle();
    expect(t.widget<TextField>(field).controller!.text, 'lab.internal');
    await t.tap(find.text('检查服务器'));
    await t.pumpAndSettle();
    await t.pump(const Duration(seconds: 13));
    await t.pumpAndSettle();
    await emit({
      'type': 'probeResult',
      'state': 'ready',
      'url': 'wss://lab.internal:7576/device',
      'requestId': id,
    });
    expect(find.text('未收到响应'), findsOneWidget);
    expect(find.text('请检查网络后重试。'), findsOneWidget);
    await t.tap(find.text('修改地址'));
    await t.pumpAndSettle();
    expect(t.widget<TextField>(field).controller!.text, 'lab.internal');
    expect(
      sent.where(
        (m) => m.containsKey('password') || m['action'] == 'saveServer',
      ),
      isEmpty,
    );
    expect(t.takeException(), isNull);
  });

  testWidgets('接入密码被明确拒绝后在原授权页重试，不自动重发或保留旧密码', (t) async {
    t.binding.platformDispatcher.accessibilityFeaturesTestValue =
        const FakeAccessibilityFeatures(disableAnimations: true);
    addTearDown(
      t.binding.platformDispatcher.clearAccessibilityFeaturesTestValue,
    );
    t.view.physicalSize = const Size(378, 418);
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

    const url = 'wss://lab.internal:7576/device';
    const base = {
      'type': 'status',
      'state': 'offline',
      'history': [
        {'url': url, 'name': '实验室'},
      ],
    };
    await t.pumpWidget(const CloudWork());
    await emit(base);
    await emit({'type': 'servers', 'urls': []});
    await t.tap(find.text('实验室'));
    await t.pumpAndSettle();
    await emit({
      'type': 'probeResult',
      'requestId': sent.last['requestId'],
      'url': url,
      'state': 'ready',
    });
    await t.enterText(find.byType(TextField), 'invalid');
    await t.tap(find.text('连接并绑定'));
    await t.pump();
    await emit({...base, 'state': 'connecting'});
    await emit(base);
    await emit({'type': 'error', 'retryUrl': url, 'text': '密码错误或已过期'});
    expect(find.text('密码错误或已过期'), findsOneWidget);
    expect(
      t.widget<TextField>(find.byType(TextField)).controller!.text,
      isEmpty,
    );
    expect(sent.where((m) => m['action'] == 'connect'), hasLength(1));
    await t.enterText(find.byType(TextField), 'new');
    await t.pumpAndSettle();
    expect(find.text('密码错误或已过期'), findsNothing);
    await t.tap(find.text('连接并绑定'));
    await t.pump();
    expect(sent.last, {'action': 'connect', 'url': url, 'password': 'new'});
    await emit({...base, 'state': 'connecting'});
    await emit({'type': 'hidden'});
    await emit(base);
    await emit({'type': 'error', 'retryUrl': url, 'text': '已经取消'});
    expect(find.byType(TextField), findsNothing);
    expect(t.takeException(), isNull);
  });

  testWidgets('手动检查不索要密码，乱序结果无效，离线仅保存地址，身份变化不能确认', (t) async {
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

    const url = 'wss://demo.lan:7576/device';
    await t.pumpWidget(const CloudWork());
    await emit({'type': 'status', 'state': 'offline'});
    await emit({'type': 'servers', 'urls': []});
    await t.tap(find.text('手动添加'));
    await t.pumpAndSettle();
    await t.enterText(find.byType(TextField), 'demo.lan');
    await t.tap(find.text('检查服务器'));
    await t.pumpAndSettle();
    final id = sent.last['requestId'] as int;
    expect(sent.last, {'action': 'probe', 'url': 'demo.lan', 'requestId': id});
    await emit({
      'type': 'probeResult',
      'requestId': id,
      'url': url,
      'state': 'offline',
      'ticket': 'offline-ticket',
    });
    expect(find.byType(TextField), findsNothing);
    await t.tap(find.text('仅保存地址'));
    expect(sent.last, {
      'action': 'saveServer',
      'url': url,
      'requestId': id + 1,
      'ticket': 'offline-ticket',
    });
    await emit({
      'type': 'serverSaved',
      'requestId': id + 1,
      'url': url,
      'state': 'offline',
      'name': '',
    });
    expect(find.text('离线'), findsOneWidget);
    await t.tap(find.text('demo.lan'));
    final stale = sent.last['requestId'];
    await t.pumpAndSettle();
    await t.tap(find.byTooltip('返回'));
    await t.pumpAndSettle();
    await t.tap(find.text('demo.lan'));
    await emit({
      'type': 'probeResult',
      'requestId': sent.last['requestId'],
      'url': url,
      'state': 'changed',
      'ticket': 'never-use',
      'code': '1234',
    });
    await emit({
      'type': 'probeResult',
      'requestId': stale,
      'url': url,
      'state': 'ready',
    });
    expect(find.text('服务器身份已变化'), findsOneWidget);
    expect(find.textContaining('服务器身份已'), findsOneWidget);
    expect(find.byType(TextField), findsNothing);
    expect(find.textContaining('核对并信任'), findsNothing);
    expect(sent.where((m) => m['action'] == 'connect'), isEmpty);
  });

  testWidgets('核对可取消，在线不擅自断开，切换仅在最终确认后提交新旧地址', (t) async {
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
    await emit({...base, 'state': 'online'});
    await t.tap(find.text('old.lan'));
    await t.pumpAndSettle();
    await emit({
      'type': 'servers',
      'urls': [url],
    });
    final listId = sent.last['requestId'];
    const identity = {
      'type': 'probeResult',
      'state': 'untrusted',
      'url': url,
      'ticket': 'challenge',
      'code': '12AF 5678 9012 3456 78BC DEF0',
    };
    await t.tap(find.text('new.lan'));
    await emit({...identity, 'requestId': sent.last['requestId']});
    await emit({
      'type': 'probeResult',
      'requestId': listId,
      'url': url,
      'state': 'ready',
    });
    expect(find.text('12AF 5678 9012 3456 78BC DEF0'), findsOneWidget);
    expect(find.byType(TextField), findsNothing);
    await t.tap(find.text('取消'));
    await t.pumpAndSettle();
    expect(sent.where((m) => m['action'] == 'trustServer'), isEmpty);
    await t.tap(find.text('new.lan'));
    final id = sent.last['requestId'] as int;
    await emit({...identity, 'requestId': id});
    await t.tap(find.text('核对并信任'));
    expect(sent.last, {
      'action': 'trustServer',
      'url': url,
      'requestId': id + 1,
      'ticket': 'challenge',
    });
    await emit({
      'type': 'probeResult',
      'requestId': id + 1,
      'url': url,
      'state': 'ready',
    });
    expect(sent.where((m) => m['action'] == 'disconnect'), isEmpty);
    await t.tap(find.text('断开当前连接'));
    expect(sent.last, {'action': 'disconnect'});
    const offline = {
      ...base,
      'history': [
        {'url': url, 'name': ''},
      ],
    };
    await emit(offline);
    await t.tap(find.text('前往授权'));
    await t.pumpAndSettle();
    await t.enterText(find.byType(TextField), 'new-password');
    await emit(offline);
    await t.tap(find.text('切换并绑定'));
    await t.pumpAndSettle();
    await t.tap(find.text('取消'));
    await t.pumpAndSettle();
    expect(sent.where((m) => m['action'] == 'connect'), isEmpty);
    await t.tap(find.text('切换并绑定'));
    await t.pumpAndSettle();
    await t.tap(find.text('确认切换'));
    await t.pumpAndSettle();
    expect(sent.last, {
      'action': 'connect',
      'url': url,
      'replaceUrl': old,
      'password': 'new-password',
    });
    expect(
      sent.where((m) => ['switch', 'removePair'].contains(m['action'])),
      isEmpty,
    );
    await emit({...offline, 'state': 'connecting'});
    expect(find.text('new.lan'), findsOneWidget);
    await emit({...offline, 'state': 'online', 'host': url});
    expect(find.text('已连接'), findsOneWidget);
  });
}
