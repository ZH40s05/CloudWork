import 'dart:convert';

import 'package:cloudwork_panel/main.dart';
// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

Finder key(String id) => find.byKey(ValueKey(id));

class Host {
  Host(this.tester);
  final WidgetTester tester;
  final messages = <Packet>[];
  final state = <String, dynamic>{
    'event': 'state',
    'installed': false,
    'running': false,
    'guideDone': false,
    'version': '',
    'bundle': '0.5.16',
    'bind': '192.168.1.10',
    'web': 7575,
    'device': 7576,
    'addresses': ['192.168.1.10', '10.0.1.2'],
    'login': false,
    'rollback': false,
    'canUpgrade': false,
    'busy': false,
    'webReady': false,
    'webError': '',
    'error': '',
  };
  List<bool> get views => messages
      .where((p) => p['action'] == 'view')
      .map((p) => p['visible'] as bool)
      .toList();
  Future<void> launch(Size size, {double dpi = 1, bool dark = false}) async {
    tester.view.devicePixelRatio = dpi;
    tester.view.physicalSize = size * dpi;
    if (dark)
      tester.platformDispatcher.platformBrightnessTestValue = Brightness.dark;
    tester.binding.defaultBinaryMessenger.setMockDecodedMessageHandler(
      serverChannel,
      (message) async {
        messages.add(jsonDecode(message!) as Packet);
        return '';
      },
    );
    addTearDown(() {
      tester.view.resetDevicePixelRatio();
      tester.view.resetPhysicalSize();
      tester.platformDispatcher.clearPlatformBrightnessTestValue();
      tester.binding.defaultBinaryMessenger.setMockDecodedMessageHandler(
        serverChannel,
        null,
      );
    });
    await tester.pumpWidget(const ServerApp());
    expect(messages.first, {'action': 'ready'});
    expect(tester.getSize(key('toolbar')), Size(size.width, 60));
  }

  Future<void> send(Packet packet) async {
    await tester.binding.defaultBinaryMessenger.handlePlatformMessage(
      serverChannel.name,
      const StringCodec().encodeMessage(jsonEncode(packet)),
      (_) {},
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
  }

  Future<void> update([Packet delta = const {}]) => send(state..addAll(delta));
  Future<void> navigate(String page) =>
      send({'event': 'navigate', 'page': page});
  Future<void> tap(Finder item) async {
    await tester.ensureVisible(item);
    await tester.pump();
    await tester.tap(item);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    await tester.pump();
  }

  Future<void> click(String text) => tap(find.text(text));
  Future<void> edit(String label, String text) async {
    await tester.enterText(key(label), text);
    await tester.pump();
  }
}

void main() {
  testWidgets('本机 USB 修复只在异常时显示，不触发开关', (t) async {
    final host = Host(t);
    await host.launch(const Size(800, 500));
    await host.update({'installed': true, 'guideDone': true});
    await host.navigate('service');
    final button = find.byTooltip('重新安装 USB 组件');
    expect(button, findsNothing);
    await host.update({'usbIssue': 'USB 服务未运行'});
    await host.tap(button);
    expect(host.messages.last['action'], 'retryUsb');
    await host.update({'busy': true});
    expect(t.widget<IconButton>(find.ancestor(of: button, matching: find.byType(IconButton))).onPressed, isNull);
    await host.update({'busy': false, 'usbIssue': '', 'receiverFailed': true});
    expect(button, findsNothing);
    await host.tap(find.byTooltip('重新安装 USB 接收主控'));
    expect(host.messages.last['action'], 'retryReceiver');
    await host.update({'receiverFailed': false});
    expect(find.byTooltip('重新安装 USB 接收主控'), findsNothing);
  });
  for (final (size, dpi) in [
    (const Size(800, 500), 1.25),
    (const Size(920, 600), 1.5),
    (const Size(1440, 900), 2.0),
  ]) {
    testWidgets('首次安装完整引导、回看与跳过 $size @ $dpi', (tester) async {
      final host = Host(tester);
      await host.launch(size, dpi: dpi, dark: dpi == 1.5);
      await host.update();
      expect(host.views, [false]);
      expect(find.text('入门指南'), findsOneWidget);
      for (final part in [
        '安装并启动',
        'wss://192.168.1.10:7576/device',
        '服务器核对码',
        '新建接入密码',
        '系统托盘',
      ]) {
        expect(find.textContaining(part), findsOneWidget);
        await host.click(part == '系统托盘' ? '完成' : '下一步');
      }
      expect(host.messages.last, {'action': 'guideDone'});
      await host.update();
      expect(find.text('入门指南'), findsNothing);
      expect(tester.widget<Switch>(key('login')).value, isFalse);
      await host.tap(key('guide'));
      await host.click('下一步');
      await host.click('上一步');
      await host.click('返回');
      expect(host.messages.last, {'action': 'guideDone'});
      expect(tester.getSize(key('toolbar')), Size(size.width, 60));
      expect(tester.takeException(), isNull);
    });
  }
  testWidgets('安装校验、网卡选择、绑定范围提示和双击保护', (tester) async {
    final host = Host(tester);
    await host.launch(const Size(800, 500));
    await host.update({'guideDone': true, 'login': true});
    expect(tester.widget<Switch>(key('login')).value, isFalse);
    await host.tap(find.byTooltip('选择本机地址'));
    await host.click('10.0.1.2');
    expect(find.text('10.0.1.2'), findsOneWidget);
    await host.edit('设备监听 IPv4', '999.1.1.1');
    await host.tap(key('install'));
    expect(find.textContaining('请输入本机'), findsOneWidget);
    await host.edit('设备监听 IPv4', '0.0.0.0');
    expect(find.textContaining('所有 IPv4 网卡'), findsOneWidget);
    await host.edit('管理端口', '7576');
    await host.tap(key('install'));
    expect(find.textContaining('不能相同'), findsOneWidget);
    await host.edit('管理端口', '65536');
    await host.tap(key('install'));
    expect(find.textContaining('端口范围'), findsOneWidget);
    await host.edit('管理端口', '8000');
    await host.tap(key('login'));
    await host.tap(key('install'));
    await host.tap(key('install'));
    expect(host.messages.where((p) => p['action'] == 'install').single, {
      'action': 'install',
      'bind': '0.0.0.0',
      'web': 8000,
      'device': 7576,
      'login': true,
    });
    await host.update({'busy': true});
    expect(find.text('处理中'), findsOneWidget);
    await host.update({'busy': false, 'error': '端口已占用'});
    expect(find.text('端口已占用'), findsOneWidget);
    expect(find.text('8000'), findsOneWidget);
    await host.tap(key('install'));
    await host.update({
      'error': '',
      'installed': true,
      'running': true,
      'web': 8000,
      'version': '0.5.16',
    });
    expect(host.views, [false, true]);
  });
  testWidgets('首次运行显示内嵌工作台，重试、浏览器和托盘导航不依赖 webReady', (tester) async {
    final host = Host(tester);
    await host.launch(const Size(920, 600));
    await host.update({
      'installed': true,
      'running': true,
      'version': '0.5.16',
    });
    expect(host.views, [true]);
    expect(find.textContaining('正在打开'), findsOneWidget);
    await host.update({'webError': 'WebView2 不可用'});
    await host.click('重试');
    expect(host.messages.last, {'action': 'retryWeb'});
    await host.click('在浏览器打开');
    expect(host.messages.last, {'action': 'browser'});
    await host.update({'webReady': true, 'webError': ''});
    expect(host.views, [true]);
    await host.navigate('guide');
    expect(host.views.last, isFalse);
    await host.click('返回');
    expect(host.views.last, isTrue);
    await host.navigate('service');
    await host.update();
    expect(host.views.last, isFalse);
    await host.tap(key('admin'));
    await host.tap(key('service'));
    await host.navigate('admin');
    await host.update({'running': false});
    expect(host.views, [true, false, true, false, true, false, true, false]);
    expect(key('start'), findsOneWidget);
  });
  testWidgets('停止确认、登录开关、停机保存、启动后自动显示工作台', (tester) async {
    final host = Host(tester);
    await host.launch(const Size(800, 500));
    await host.update({
      'installed': true,
      'running': true,
      'webReady': true,
      'version': '0.5.16',
    });
    await host.tap(key('service'));
    expect(tester.widget<TextField>(key('设备端口')).enabled, isFalse);
    await host.tap(key('login'));
    expect(host.messages.last, {'action': 'login', 'enabled': true});
    await host.update({'login': true});
    expect(tester.widget<Switch>(key('login')).value, isTrue);
    await host.tap(key('stop'));
    expect(host.messages.last, {'action': 'setupGuard', 'hold': true});
    expect(host.views.last, isFalse);
    await host.click('取消');
    expect(host.messages.last, {'action': 'setupGuard', 'hold': false});
    expect(host.messages.where((p) => p['action'] == 'stop'), isEmpty);
    await host.tap(key('stop'));
    await host.click('确认停止');
    expect(host.messages.last, {'action': 'stop'});
    await host.update({'running': false});
    await host.edit('设备端口', '8787');
    expect(host.messages.last, {'action': 'setupGuard', 'hold': true});
    await host.update();
    await host.navigate('guide');
    await host.click('返回');
    expect(find.text('8787'), findsOneWidget);
    await host.click('保存设置');
    expect(host.messages.last, {
      'action': 'configure',
      'bind': '192.168.1.10',
      'web': 7575,
      'device': 8787,
    });
    await host.update({'device': 8787});
    expect(host.messages.last, {'action': 'setupGuard', 'hold': false});
    await host.tap(key('start'));
    expect(host.messages.last, {'action': 'start'});
    await host.update({'busy': true});
    await host.update({'busy': false, 'running': true});
    expect(host.views, [true, false, true]);
  });
  testWidgets('仅在宿主允许时展示升级回退，确认框之前保持视图隐藏', (tester) async {
    final host = Host(tester);
    await host.launch(const Size(920, 600));
    await host.update({
      'installed': true,
      'version': '0.5.15',
      'guideDone': true,
    });
    expect(find.text('回退到上一版本'), findsNothing);
    expect(find.text('升级至 0.5.16'), findsNothing);
    await host.update({'rollback': true, 'canUpgrade': true});
    await host.click('升级至 0.5.16');
    await host.click('确认升级');
    expect(host.messages.last, {'action': 'upgrade'});
    await host.update({'canUpgrade': false, 'version': '0.5.16'});
    await host.click('回退到上一版本');
    await host.click('确认回退');
    expect(host.messages.last, {'action': 'rollback'});
  });
  testWidgets('未安装默认不随登录启动，刷新时保留已编辑的端口', (tester) async {
    final host = Host(tester);
    await host.launch(const Size(800, 500));
    await host.update({'guideDone': true});
    await host.edit('设备端口', '6789');
    await host.tap(find.byTooltip('刷新状态'));
    expect(host.messages.last, {'action': 'refresh'});
    await host.update();
    await host.tap(key('install'));
    expect(host.messages.last, {
      'action': 'install',
      'bind': '192.168.1.10',
      'web': 7575,
      'device': 6789,
      'login': false,
    });
  });
  testWidgets('确认框开启期间托盘切换工作台，不显示 WebView 或发出过时命令', (tester) async {
    final host = Host(tester);
    await host.launch(const Size(800, 500));
    await host.update({
      'installed': true,
      'running': true,
      'webReady': true,
      'version': '0.5.16',
    });
    await host.tap(key('service'));
    await host.tap(key('stop'));
    await host.navigate('admin');
    expect(host.views, [true, false]);
    await host.click('确认停止');
    expect(host.views, [true, false, true]);
    expect(host.messages.where((p) => p['action'] == 'stop'), isEmpty);
  });
  testWidgets('系统文字放大后，固定标题栏仍兼容 800×500', (tester) async {
    tester.platformDispatcher.textScaleFactorTestValue = 1.5;
    addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
    final host = Host(tester);
    await host.launch(const Size(800, 500));
    await host.update();
    await host.click('跳过教程');
    expect(tester.getSize(key('toolbar')), const Size(800, 60));
  });
  testWidgets('网页独占管理区，空数据也不重画侧栏、设备或引导', (tester) async {
    final host = Host(tester);
    await host.launch(const Size(1120, 700));
    await host.update({'installed': true, 'running': true, 'webReady': true});
    await host.send({
      'event': 'workspace',
      'empty': true,
      'theme': 'dark',
      'modal': false,
    });
    expect(host.views.last, isTrue);
    expect(key('sidebar'), findsNothing);
    expect(key('choose-keys'), findsNothing);
    expect(key('theme'), findsNothing);
    expect(key('service'), findsOneWidget);
    expect(host.messages.where((p) => p['action'] == 'layout').last, {
      'action': 'layout',
      'theme': 'dark',
    });
    await host.tap(key('service'));
    expect(host.views.last, isFalse);
    await host.tap(key('admin'));
    expect(host.views.last, isTrue);
    expect(host.messages.any((m) => m['action'] == 'page'), isFalse);
  });
  testWidgets('管理页对话框阻止跳到本机设置与教程', (tester) async {
    final host = Host(tester);
    await host.launch(const Size(800, 500));
    await host.update({'installed': true, 'running': true, 'webReady': true});
    await host.send({'event': 'workspace', 'modal': true});
    await host.navigate('service');
    expect(host.views, [true]);
    expect(tester.widget<IconButton>(key('service')).onPressed, isNull);
    await host.send({'event': 'workspace', 'modal': false});
    await host.navigate('service');
    expect(host.views, [true, false]);
  });
  testWidgets('首次安装版教程与窗框、主题同步', (tester) async {
    final host = Host(tester);
    await host.launch(const Size(1120, 700));
    await host.update({'installed': true, 'version': '0.5.16'});
    expect(find.text('入门指南'), findsOneWidget);
    expect(find.textContaining('安装并启动'), findsNothing);
    await host.tap(key('service'));
    await host.tap(key('maximize'));
    expect(host.messages.last['action'], 'maximize');
    await host.send({'event': 'frame', 'maximized': true, 'theme': 'light'});
    expect(find.byTooltip('还原'), findsOneWidget);
    await host.tap(key('theme'));
    expect(host.messages.last['theme'], 'dark');
    await host.tap(key('theme'));
    await host.tap(key('hide'));
    expect(host.messages.last['action'], 'hide');
  });
  testWidgets('本机切换保留过渡，状态刷新不重建页面', (tester) async {
    final host = Host(tester);
    await host.launch(const Size(960, 610));
    await host.update({'installed': true, 'running': true, 'webReady': true});
    await tester.tap(key('service'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 75));
    expect(key('stop'), findsOneWidget);
    await tester.pumpAndSettle();
    final before = tester.element(key('stop'));
    await host.update();
    expect(tester.element(key('stop')), same(before));
  });
  testWidgets('减弱动画直接切换，后台托盘暂停动画，首次与回看分离', (tester) async {
    tester.platformDispatcher.accessibilityFeaturesTestValue =
        const FakeAccessibilityFeatures(disableAnimations: true);
    addTearDown(tester.platformDispatcher.clearAccessibilityFeaturesTestValue);
    final host = Host(tester);
    await host.launch(const Size(975, 600));
    await host.update({'installed': true, 'running': false});
    expect(find.text('跳过教程'), findsOneWidget);
    await tester.tap(find.text('下一步'));
    await tester.pump();
    expect(find.text('让另一台电脑找到服务端'), findsOneWidget);
    expect(find.text('在这台电脑上运行 CloudWork'), findsNothing);
    await host.click('跳过教程');
    await host.tap(key('guide'));
    expect(find.text('返回'), findsOneWidget);
    await host.send({'event': 'visibility', 'visible': false});
    expect(
      TickerMode.valuesOf(tester.element(key('toolbar'))).enabled,
      isFalse,
    );
    await host.send({'event': 'visibility', 'visible': true});
    expect(TickerMode.valuesOf(tester.element(key('toolbar'))).enabled, isTrue);
  });
  testWidgets('页面右侧为原生按钮预留空间，窄窗不重叠、最大化不留空栏', (tester) async {
    final host = Host(tester);
    await host.launch(const Size(980, 680));
    await host.update({'installed': true, 'running': true, 'webReady': true});
    expect(
      tester.getRect(key('service')).left,
      greaterThanOrEqualTo(980 - 300),
    );
    expect(tester.getCenter(key('maximize')).dy, 36);
    tester.view.physicalSize = const Size(760, 500);
    await tester.pumpAndSettle();
    expect(
      tester.getRect(key('service')).left,
      greaterThanOrEqualTo(760 - 192),
    );
    expect(find.byTooltip('本机服务'), findsOneWidget);
    expect(key('browser'), findsNothing);
    await host.send({'event': 'frame', 'maximized': true});
    expect(tester.getCenter(key('maximize')).dy, 30);
    expect(tester.getCenter(key('maximize')).dx, 760 - 62);
  });
}
