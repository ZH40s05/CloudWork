import 'dart:async';
import 'dart:convert';

// Keep the SDK Material facade for the dependency-free offline build.
// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
part 'shell.dart';
part 'local.dart';

const serverChannel = BasicMessageChannel<String>(
  'cloudwork/server',
  StringCodec(),
);
const toolbarHeight = 60.0;
final _appearance = ValueNotifier(ThemeMode.system);

void main() => runApp(const ServerApp());

class ServerApp extends StatelessWidget {
  const ServerApp({super.key});

  ThemeData _theme(Brightness brightness) {
    final dark = brightness == Brightness.dark;
    final colors =
        ColorScheme.fromSeed(
          seedColor: const Color(0xff2164f5),
          brightness: brightness,
        ).copyWith(
          primary: dark ? const Color(0xff377af6) : const Color(0xff2166f6),
          onPrimary: Colors.white,
          onSurface: dark ? const Color(0xfff5f6f8) : const Color(0xff171c25),
          onSurfaceVariant: dark
              ? const Color(0xffa9b0ba)
              : const Color(0xff606a7b),
          surface: dark ? const Color(0xff202123) : Colors.white,
          surfaceContainer: dark
              ? const Color(0xff2f3135)
              : const Color(0xfff2f4f7),
          outlineVariant: dark
              ? const Color(0xff37393e)
              : const Color(0xffe6e9ef),
          primaryContainer: dark
              ? const Color(0xff25395a)
              : const Color(0xffe2ecff),
        );
    final shape = RoundedRectangleBorder(
      borderRadius: BorderRadius.circular(9),
    );
    return ThemeData(
      colorScheme: colors,
      brightness: brightness,
      fontFamily: 'Segoe UI',
      fontFamilyFallback: const ['Microsoft YaHei UI', 'Noto Sans CJK SC'],
      scaffoldBackgroundColor: colors.surface,
      dividerColor: colors.outlineVariant,
      tooltipTheme: const TooltipThemeData(
        waitDuration: Duration(milliseconds: 500),
      ),
      splashFactory: NoSplash.splashFactory,
      materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
      filledButtonTheme: FilledButtonThemeData(
        style: FilledButton.styleFrom(
          minimumSize: const Size(0, 36),
          visualDensity: VisualDensity.standard,
          shape: shape,
        ),
      ),
      outlinedButtonTheme: OutlinedButtonThemeData(
        style: OutlinedButton.styleFrom(
          foregroundColor: dark ? const Color(0xff80acff) : colors.primary,
          minimumSize: const Size(0, 36),
          visualDensity: VisualDensity.standard,
          shape: shape,
          side: BorderSide(color: colors.outlineVariant),
        ),
      ),
      textButtonTheme: TextButtonThemeData(
        style: TextButton.styleFrom(
          shape: shape,
          foregroundColor: dark ? const Color(0xff80acff) : colors.primary,
        ),
      ),
      inputDecorationTheme: InputDecorationTheme(
        filled: true,
        fillColor: colors.surface,
        contentPadding: const EdgeInsets.symmetric(
          horizontal: 12,
          vertical: 13,
        ),
        isDense: true,
        enabledBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(9),
          borderSide: BorderSide(color: colors.outlineVariant),
        ),
        focusedBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(9),
          borderSide: BorderSide(color: colors.primary, width: 1.5),
        ),
        disabledBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(9),
          borderSide: BorderSide(color: colors.outlineVariant),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) => ValueListenableBuilder<ThemeMode>(
    valueListenable: _appearance,
    builder: (_, mode, child) => MaterialApp(
      debugShowCheckedModeBanner: false,
      title: 'CloudWork 服务端',
      theme: _theme(Brightness.light),
      darkTheme: _theme(Brightness.dark),
      themeMode: mode,
      themeAnimationDuration:
          WidgetsBinding
              .instance
              .platformDispatcher
              .accessibilityFeatures
              .disableAnimations
          ? Duration.zero
          : const Duration(milliseconds: 200),
      themeAnimationCurve: Curves.easeOutCubic,
      home: const ServerPanel(),
    ),
  );
}

typedef Packet = Map<String, dynamic>;

class _Status {
  const _Status(this.data);
  final Packet data;
  bool get installed => data['installed'] == true;
  bool get running => data['running'] == true;
  bool get login => data['login'] == true;
  bool get busy => data['busy'] == true;
  bool get webReady => data['webReady'] == true;
  String get bind => data['bind'] ?? '';
  String get web => '${data['web'] ?? 7575}';
  String get device => '${data['device'] ?? 7576}';
  String get bundle => data['bundle'] ?? '';
  String get version => data['version'] ?? '';
  String get error => data['error'] ?? '';
  String get webError => data['webError'] ?? '';
  List<String> get addresses => (data['addresses'] as List? ?? const [])
      .whereType<String>()
      .where((value) => value.isNotEmpty)
      .toSet()
      .toList();
}

enum _Page { service, admin, guide }

class ServerPanel extends StatefulWidget {
  const ServerPanel({super.key});
  @override
  State<ServerPanel> createState() => _ServerPanelState();
}

class _ServerPanelState extends State<ServerPanel> {
  _Status status = const _Status({});
  bool received = false, login = false;
  bool _edited = false, _confirming = false;
  bool get edited => _edited;
  bool get confirming => _confirming;
  set edited(bool value) => _guardSetup(dirty: value, dialog: confirming);
  set confirming(bool value) => _guardSetup(dirty: edited, dialog: value);

  void _guardSetup({required bool dirty, required bool dialog}) {
    final changed = (edited || confirming) != (dirty || dialog);
    _edited = dirty;
    _confirming = dialog;
    if (changed) _send('setupGuard', {'hold': dirty || dialog});
  }

  bool? lastView;
  String? pending, problem;
  final bind = TextEditingController(),
      web = TextEditingController(),
      device = TextEditingController();
  _Page page = _Page.service, backTo = _Page.service;
  int step = 0;
  bool get busy => status.busy || pending != null;
  bool get editable => received && !busy && !status.running;
  ColorScheme get colors => Theme.of(context).colorScheme;
  TextStyle get caption =>
      TextStyle(fontSize: 13, height: 1.55, color: colors.onSurfaceVariant);
  bool get dark => colors.brightness == Brightness.dark;
  Color get success => dark ? const Color(0xff6dd7ab) : const Color(0xff087751);
  Color get link => dark ? const Color(0xff80acff) : colors.primary;
  Color get subtle => dark ? const Color(0xff191a1c) : const Color(0xfff6f7f9);
  Color get health => status.running ? success : colors.onSurfaceVariant;
  bool maximized = false, modal = false;
  bool visible = true;
  bool onboarding = false;
  String? sentLayout;
  void _update(VoidCallback fn) => setState(fn);

  @override
  void initState() {
    super.initState();
    serverChannel.setMessageHandler(_message);
    _send('ready');
  }

  @override
  void dispose() {
    serverChannel.setMessageHandler(null);
    bind.dispose();
    web.dispose();
    device.dispose();
    super.dispose();
  }

  void _send(String action, [Packet fields = const {}]) {
    unawaited(serverChannel.send(jsonEncode({'action': action, ...fields})));
  }

  void _request(String action, [Packet fields = const {}]) {
    if (busy) return;
    setState(() {
      pending = action;
      problem = null;
    });
    _send(action, fields);
  }

  void _syncView() {
    final visible = page == _Page.admin && status.running && !confirming;
    if (visible == lastView) return;
    lastView = visible;
    _send('view', {'visible': visible});
  }

  void _resetFields() {
    // A host refresh must not move the caret in an unchanged field.
    final address = status.bind.isNotEmpty
        ? status.bind
        : status.addresses.firstOrNull ?? '';
    if (bind.text != address) bind.text = address;
    if (web.text != status.web) web.text = status.web;
    if (device.text != status.device) device.text = status.device;
    login = status.installed && status.login;
    edited = false;
    problem = null;
  }

  // StringCodec requires a reply string; the host does not consume it.
  Future<String> _message(String? value) async {
    if (!mounted || value == null) return '';
    final Object? packet;
    try {
      packet = jsonDecode(value);
    } on FormatException {
      return '';
    }
    if (packet is! Packet) return '';
    if (packet['event'] == 'workspace') {
      if (status.running) {
        final open = packet['modal'] == true;
        setState(() => modal = open);
        final theme = packet['theme'];
        if (theme == 'dark' || theme == 'light') {
          _appearance.value = theme == 'dark'
              ? ThemeMode.dark
              : ThemeMode.light;
          if (sentLayout != theme)
            _send('rememberTheme', {'dark': theme == 'dark'});
        }
      }
    } else if (packet['event'] == 'visibility') {
      final shown = packet['visible'] == true;
      if (visible != shown) setState(() => visible = shown);
    } else if (packet['event'] == 'frame') {
      final zoom = packet['maximized'] == true;
      setState(() => maximized = zoom);
      if (packet['theme'] == 'dark' || packet['theme'] == 'light')
        _appearance.value = packet['theme'] == 'dark'
            ? ThemeMode.dark
            : ThemeMode.light;
    } else if (packet['event'] == 'help') {
      if (!confirming && !modal) _navigate(_Page.guide);
    } else if (packet['event'] == 'navigate') {
      switch (packet['page']) {
        case 'admin':
          _navigate(_Page.admin);
        case 'service':
          _navigate(_Page.service);
        case 'guide':
          _navigate(_Page.guide);
      }
    } else if (packet['event'] == 'state') {
      final next = _Status(packet);
      setState(() {
        final previous = status;
        status = next;
        if (!next.running || next.webError.isNotEmpty) modal = false;
        final saved =
            !status.busy &&
            status.error.isEmpty &&
            (pending == 'install' || pending == 'configure');
        if (!edited || saved || status.installed != previous.installed)
          _resetFields();
        if (!status.busy) pending = null;
        if (!received &&
            status.data['canUpgrade'] != true &&
            !status.running &&
            status.data['guideDone'] != true) {
          page = _Page.guide;
          onboarding = true;
        } else if (page != _Page.guide) {
          if (status.running && !previous.running && status.error.isEmpty) {
            page = _Page.admin;
          } else if (!status.running || status.error.isNotEmpty) {
            page = _Page.service;
          }
        }
        received = true;
      });
      _syncView();
    }
    return '';
  }

  void _navigate(_Page target) {
    // A tray command must not strand a dialog in a hidden management view.
    if (modal && page == _Page.admin) return;
    final leaving = page == _Page.guide && target != _Page.guide;
    FocusManager.instance.primaryFocus?.unfocus();
    setState(() {
      if (leaving) onboarding = false;
      if (target == _Page.guide) {
        if (page != _Page.guide) backTo = page;
        step = 0;
      }
      page = target == _Page.admin && !status.running ? _Page.service : target;
    });
    _syncView();
    if (leaving) _send('guideDone');
  }

  Future<void> _confirm(
    String action,
    String title,
    String explanation,
    String submit,
  ) async {
    if (confirming || busy) return;
    confirming = true;
    _syncView();
    final snapshot = status;
    final route = DialogRoute<bool>(
      context: context,
      animationStyle: AnimationStyle(
        duration: _motion(context, 180),
        reverseDuration: _motion(context, 150),
        curve: Curves.easeOutCubic,
        reverseCurve: Curves.easeInCubic,
      ),
      builder: (dialog) => AlertDialog(
        backgroundColor: colors.surface,
        surfaceTintColor: Colors.transparent,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(16),
          side: BorderSide(color: colors.outlineVariant),
        ),
        titleTextStyle: TextStyle(
          fontFamily: 'Segoe UI',
          fontFamilyFallback: const ['Microsoft YaHei UI'],
          fontSize: 19,
          fontWeight: FontWeight.w600,
          color: colors.onSurface,
        ),
        title: Text(title),
        content: Text(explanation),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(dialog, false),
            child: const Text('取消'),
          ),
          FilledButton(
            style: action == 'stop'
                ? FilledButton.styleFrom(
                    backgroundColor: const Color(0xffc63241),
                    foregroundColor: Colors.white,
                  )
                : null,
            onPressed: () => Navigator.pop(dialog, true),
            child: Text(submit),
          ),
        ],
      ),
    );
    final accepted = await Navigator.of(context).push(route);
    await route.completed;
    if (!mounted) return;
    confirming = false;
    _syncView();
    if (accepted != true ||
        busy ||
        page != _Page.service ||
        snapshot.running != status.running ||
        snapshot.version != status.version)
      return;
    if (action == 'upgrade' && status.data['canUpgrade'] != true ||
        action == 'rollback' && status.data['rollback'] != true)
      return;
    _request(action);
  }

  void _save() {
    final address = bind.text.trim();
    final bytes = address.split('.');
    final webPort = int.tryParse(web.text),
        devicePort = int.tryParse(device.text);
    String? error;
    if (bytes.length != 4 ||
        bytes.any(
          (v) =>
              !RegExp(r'^(0|[1-9][0-9]{0,2})$').hasMatch(v) ||
              int.parse(v) > 255,
        ) ||
        bytes.first == '127' ||
        int.parse(bytes.first) >= 224 ||
        bytes.first == '0' && address != '0.0.0.0') {
      error = '请输入本机 IPv4 地址，例如 192.168.1.10。';
    } else if (webPort == null ||
        devicePort == null ||
        webPort < 1 ||
        webPort > 65535 ||
        devicePort < 1 ||
        devicePort > 65535) {
      error = '端口范围为 1–65535。';
    } else if (webPort == devicePort) {
      error = '管理端口和设备端口不能相同。';
    }
    if (error != null) {
      setState(() => problem = error);
      return;
    }
    _request(status.installed ? 'configure' : 'install', {
      'bind': address,
      'web': webPort,
      'device': devicePort,
      if (!status.installed) 'login': login,
    });
  }

  void _changed(String value) => setState(() {
    edited = true;
    problem = null;
  });

  void _layout() {
    final tone = dark ? 'dark' : 'light';
    if (tone == sentLayout) return;
    sentLayout = tone;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && sentLayout == tone) _send('layout', {'theme': tone});
    });
  }

  void _toggleTheme() {
    _send('rememberTheme', {'dark': !dark});
    _appearance.value = dark ? ThemeMode.light : ThemeMode.dark;
  }

  Widget _content() {
    if (!received) return const Center(child: CircularProgressIndicator());
    final identity = page == _Page.admin && !status.webReady
        ? 'connecting'
        : page.name;
    return _PageChange(identity, switch (page) {
      _Page.service => _service(),
      _Page.guide => _guide(),
      _Page.admin => _workspace(),
    }, fill: true);
  }

  @override
  Widget build(BuildContext context) {
    _layout();
    return CallbackShortcuts(
      bindings: {
        const SingleActivator(LogicalKeyboardKey.escape): () {
          if (page == _Page.guide)
            _navigate(backTo);
          else if (page == _Page.service && status.running && !edited)
            _navigate(_Page.admin);
        },
        const SingleActivator(LogicalKeyboardKey.f1): () {
          if (!modal && !confirming) _navigate(_Page.guide);
        },
        const SingleActivator(LogicalKeyboardKey.f5): () {
          if (!modal && !busy) {
            if (page == _Page.admin)
              _send('refreshWeb');
            else
              _send('refresh');
          }
        },
      },
      child: Focus(
        autofocus: true,
        child: TickerMode(
          enabled: visible,
          child: Scaffold(
            body: Column(
              children: [
                _titleBar(),
                Expanded(child: _content()),
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _workspace() {
    if (status.webReady && status.webError.isEmpty)
      return ColoredBox(color: colors.surface);
    final failed = status.webError.isNotEmpty;
    return Center(
      child: SingleChildScrollView(
        padding: const EdgeInsets.all(28),
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 480),
          child: Column(
            children: [
              if (failed)
                Icon(
                  Icons.web_asset_off_outlined,
                  size: 42,
                  color: colors.onSurfaceVariant,
                )
              else
                const CircularProgressIndicator(),
              const SizedBox(height: 16),
              Text(
                failed ? '无法打开管理工作台' : '正在打开管理工作台…',
                style: const TextStyle(
                  fontSize: 20,
                  fontWeight: FontWeight.w600,
                ),
              ),
              if (failed)
                Padding(
                  padding: const EdgeInsets.only(top: 10),
                  child: Text(
                    status.webError,
                    style: caption,
                    textAlign: TextAlign.center,
                  ),
                ),
              const SizedBox(height: 24),
              Wrap(
                spacing: 10,
                runSpacing: 8,
                alignment: WrapAlignment.center,
                children: [
                  if (failed)
                    OutlinedButton(
                      onPressed: () => _send('retryWeb'),
                      child: const Text('重试'),
                    ),
                  FilledButton.icon(
                    onPressed: () => _send('browser'),
                    icon: const Icon(Icons.open_in_new, size: 17),
                    label: const Text('在浏览器打开'),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}
