import 'dart:async';
import 'dart:convert';

// Keep the SDK Material facade for the dependency-free offline build.
// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

const serverChannel = BasicMessageChannel<String>(
  'cloudwork/server',
  StringCodec(),
);
const toolbarHeight = 56.0; // The native WebView begins immediately below it.

void main() => runApp(const ServerApp());

class ServerApp extends StatelessWidget {
  const ServerApp({super.key});

  ThemeData _theme(Brightness brightness) {
    final dark = brightness == Brightness.dark;
    final colors =
        ColorScheme.fromSeed(
          seedColor: const Color(0xff2463eb),
          brightness: brightness,
        ).copyWith(
          primary: dark ? const Color(0xff96bbff) : const Color(0xff215ee3),
          onPrimary: dark ? const Color(0xff0a255a) : Colors.white,
          primaryContainer: dark
              ? const Color(0xff22395f)
              : const Color(0xffeaf1ff),
          onSurface: dark ? const Color(0xffedf1f8) : const Color(0xff182234),
          onSurfaceVariant: dark
              ? const Color(0xffadbbcc)
              : const Color(0xff59697e),
          surface: dark ? const Color(0xff1d222b) : Colors.white,
          surfaceContainer: dark
              ? const Color(0xff272e39)
              : const Color(0xfff1f4f9),
          outlineVariant: dark
              ? const Color(0xff343f50)
              : const Color(0xffdfe5ee),
        );
    final shape = RoundedRectangleBorder(
      borderRadius: BorderRadius.circular(9),
    );
    return ThemeData(
      colorScheme: colors,
      brightness: brightness,
      fontFamily: 'Segoe UI',
      fontFamilyFallback: const ['Microsoft YaHei UI', 'Noto Sans CJK SC'],
      scaffoldBackgroundColor: dark
          ? const Color(0xff141922)
          : const Color(0xfff6f8fc),
      splashFactory: NoSplash.splashFactory,
      materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
      filledButtonTheme: FilledButtonThemeData(
        style: FilledButton.styleFrom(
          minimumSize: const Size(0, 40),
          shape: shape,
        ),
      ),
      outlinedButtonTheme: OutlinedButtonThemeData(
        style: OutlinedButton.styleFrom(
          minimumSize: const Size(0, 40),
          shape: shape,
          side: BorderSide(color: colors.outlineVariant),
        ),
      ),
      textButtonTheme: TextButtonThemeData(
        style: TextButton.styleFrom(shape: shape),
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
  Widget build(BuildContext context) => MaterialApp(
    debugShowCheckedModeBanner: false,
    title: 'CloudWork 服务端',
    theme: _theme(Brightness.light),
    darkTheme: _theme(Brightness.dark),
    home: const ServerPanel(),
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
  bool received = false, login = false, edited = false, confirming = false;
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
  Color get health => status.running
      ? (Theme.of(context).brightness == Brightness.dark
            ? const Color(0xff62d6ac)
            : const Color(0xff087955))
      : colors.onSurfaceVariant;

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
    if (packet['event'] == 'navigate') {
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
        final saved =
            !status.busy &&
            status.error.isEmpty &&
            (pending == 'install' || pending == 'configure');
        if (!edited || saved || status.installed != previous.installed)
          _resetFields();
        if (!status.busy) pending = null;
        if (!received &&
            !status.installed &&
            !status.running &&
            status.data['guideDone'] != true) {
          page = _Page.guide;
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
    final leaving = page == _Page.guide && target != _Page.guide;
    FocusManager.instance.primaryFocus?.unfocus();
    setState(() {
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
      builder: (dialog) => AlertDialog(
        title: Text(title),
        content: Text(explanation),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(dialog, false),
            child: const Text('取消'),
          ),
          FilledButton(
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

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      body: Column(
        children: [
          SizedBox(
            key: const ValueKey('toolbar'),
            height: toolbarHeight,
            child: _header(),
          ),
          Expanded(
            child: !received
                ? const Center(child: CircularProgressIndicator())
                : switch (page) {
                    _Page.admin => _workspace(),
                    _Page.service => _service(),
                    _Page.guide => _guide(),
                  },
          ),
        ],
      ),
    );
  }

  Widget _header() {
    final compact = MediaQuery.sizeOf(context).width < 880;
    Widget tab(_Page target, IconData icon, String text) {
      final active = page == target;
      return Semantics(
        selected: active,
        child: TextButton.icon(
          key: ValueKey(target.name),
          onPressed: !received || target == _Page.admin && !status.running
              ? null
              : () => _navigate(target),
          style: TextButton.styleFrom(
            foregroundColor: active ? colors.primary : colors.onSurfaceVariant,
            backgroundColor: active ? colors.primaryContainer : null,
            padding: EdgeInsets.symmetric(horizontal: compact ? 10 : 15),
            minimumSize: const Size(0, 36),
          ),
          icon: Icon(icon, size: 18),
          label: Text(
            text,
            style: TextStyle(
              fontWeight: active ? FontWeight.w600 : FontWeight.w500,
            ),
          ),
        ),
      );
    }

    return Material(
      color: colors.surface,
      child: Container(
        decoration: BoxDecoration(
          border: Border(bottom: BorderSide(color: colors.outlineVariant)),
        ),
        padding: EdgeInsets.symmetric(horizontal: compact ? 16 : 23),
        child: Row(
          children: [
            // Fit navigation to the space left by the live status and tutorial.
            Expanded(
              child: FittedBox(
                fit: BoxFit.scaleDown,
                alignment: Alignment.centerLeft,
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    DecoratedBox(
                      decoration: BoxDecoration(
                        gradient: const LinearGradient(
                          colors: [Color(0xff5086fb), Color(0xff1851d8)],
                          begin: Alignment.topLeft,
                          end: Alignment.bottomRight,
                        ),
                        borderRadius: BorderRadius.circular(9),
                      ),
                      child: const SizedBox.square(
                        dimension: 32,
                        child: Icon(
                          Icons.cloud_rounded,
                          color: Colors.white,
                          size: 22,
                        ),
                      ),
                    ),
                    const SizedBox(width: 10),
                    const Text(
                      'CloudWork 服务端',
                      style: TextStyle(
                        fontWeight: FontWeight.w600,
                        fontSize: 16,
                      ),
                    ),
                    SizedBox(width: compact ? 20 : 34),
                    tab(_Page.admin, Icons.space_dashboard_outlined, '管理工作台'),
                    const SizedBox(width: 4),
                    tab(_Page.service, Icons.dns_outlined, '本机服务'),
                  ],
                ),
              ),
            ),
            const SizedBox(width: 12),
            if (received) ...[
              if (busy)
                const SizedBox.square(
                  dimension: 13,
                  child: CircularProgressIndicator(strokeWidth: 2),
                )
              else
                Container(
                  width: 8,
                  height: 8,
                  decoration: BoxDecoration(
                    color: health,
                    shape: BoxShape.circle,
                  ),
                ),
              const SizedBox(width: 8),
              Text(
                busy
                    ? '处理中'
                    : status.running
                    ? '运行中'
                    : status.installed
                    ? '已停止'
                    : '未安装',
                style: TextStyle(
                  fontSize: 13,
                  color: busy ? colors.primary : health,
                  fontWeight: FontWeight.w600,
                ),
              ),
            ],
            const VerticalDivider(indent: 18, endIndent: 18, width: 30),
            tab(_Page.guide, Icons.help_outline_rounded, '教程'),
          ],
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

  Widget _surface(Widget child, {double padding = 22}) => Container(
    padding: EdgeInsets.all(padding),
    decoration: BoxDecoration(
      color: colors.surface,
      borderRadius: BorderRadius.circular(16),
      border: Border.all(color: colors.outlineVariant),
    ),
    child: child,
  );

  Widget _section(IconData icon, String title) => Row(
    children: [
      Icon(icon, color: colors.primary, size: 20),
      const SizedBox(width: 9),
      Text(
        title,
        style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600),
      ),
    ],
  );

  Widget _notice(String text, {bool error = false}) {
    final color = error ? colors.error : colors.onSurfaceVariant;
    return Semantics(
      liveRegion: error,
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Padding(
            padding: const EdgeInsets.only(top: 2),
            child: Icon(
              error ? Icons.error_outline : Icons.info_outline,
              size: 16,
              color: color,
            ),
          ),
          const SizedBox(width: 7),
          Expanded(
            child: Text(text, style: caption.copyWith(color: color)),
          ),
        ],
      ),
    );
  }

  Widget _field(TextEditingController control, String text, {Widget? end}) {
    final port = control != bind;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(text, style: const TextStyle(fontWeight: FontWeight.w500)),
        const SizedBox(height: 7),
        TextField(
          key: ValueKey(text),
          controller: control,
          enabled: editable,
          keyboardType: port ? TextInputType.number : TextInputType.text,
          inputFormatters: port
              ? [
                  FilteringTextInputFormatter.digitsOnly,
                  LengthLimitingTextInputFormatter(5),
                ]
              : null,
          onChanged: _changed,
          textInputAction: TextInputAction.next,
          style: TextStyle(fontSize: 15, color: colors.onSurface),
          decoration: InputDecoration(
            hintText: port ? null : '选择或输入本机地址',
            suffixIcon: end,
            fillColor: editable ? colors.surface : colors.surfaceContainer,
          ),
        ),
      ],
    );
  }

  Widget _network() {
    final addresses = {...status.addresses, '0.0.0.0'};
    return _surface(
      Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          _section(Icons.lan_outlined, '网络设置'),
          const SizedBox(height: 18),
          _field(
            bind,
            '设备监听 IPv4',
            end: PopupMenuButton<String>(
              enabled: editable,
              tooltip: '选择本机地址',
              icon: const Icon(Icons.expand_more_rounded),
              onSelected: (address) {
                bind.text = address;
                _changed(address);
              },
              itemBuilder: (_) => [
                for (final ip in addresses)
                  PopupMenuItem(
                    value: ip,
                    child: Text(ip == '0.0.0.0' ? '0.0.0.0  ·  所有网卡' : ip),
                  ),
              ],
            ),
          ),
          const SizedBox(height: 9),
          if (bind.text.trim() == '0.0.0.0')
            _notice('将监听所有 IPv4 网卡，请仅向可信网络开放设备端口。')
          else
            Text('其他电脑通过这个地址和设备端口接入。', style: caption),
          const SizedBox(height: 16),
          Row(
            children: [
              Expanded(child: _field(device, '设备端口')),
              const SizedBox(width: 14),
              Expanded(child: _field(web, '管理端口')),
            ],
          ),
          const SizedBox(height: 9),
          Text('管理端口仅供本机访问。', style: caption),
          if (problem != null) ...[
            const SizedBox(height: 12),
            _notice(problem!, error: true),
          ],
          if (status.installed) ...[
            const SizedBox(height: 18),
            if (status.running)
              _notice('如需修改网络设置，请先停止服务。')
            else
              Row(
                children: [
                  FilledButton(
                    onPressed: edited && editable ? _save : null,
                    child: const Text('保存设置'),
                  ),
                  const SizedBox(width: 12),
                  TextButton(
                    onPressed: edited && editable
                        ? () => setState(_resetFields)
                        : null,
                    child: const Text('撤销修改'),
                  ),
                ],
              ),
          ],
        ],
      ),
    );
  }

  Widget _controls() {
    final running = status.running;
    final installed = status.installed;
    final canUpgrade = status.data['canUpgrade'] == true,
        rollback = status.data['rollback'] == true;
    final version = installed ? status.version : status.bundle;
    return _surface(
      Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          _section(Icons.tune_rounded, '服务控制'),
          const SizedBox(height: 15),
          Row(
            children: [
              const Expanded(child: Text('登录 Windows 时启动')),
              Switch(
                key: const ValueKey('login'),
                value: installed ? status.login : login,
                onChanged: busy
                    ? null
                    : (value) {
                        if (installed) {
                          _request('login', {'enabled': value});
                        } else {
                          setState(() {
                            login = value;
                            edited = true;
                          });
                        }
                      },
              ),
            ],
          ),
          const SizedBox(height: 11),
          if (!installed)
            FilledButton.icon(
              key: const ValueKey('install'),
              onPressed: busy ? null : _save,
              icon: const Icon(Icons.download_rounded, size: 19),
              label: const Text('安装并启动'),
            )
          else if (running)
            OutlinedButton.icon(
              key: const ValueKey('stop'),
              onPressed: busy
                  ? null
                  : () => _confirm(
                      'stop',
                      '停止本机服务？',
                      '所有已连接的设备将断开，进行中的操作也会中断。',
                      '确认停止',
                    ),
              icon: const Icon(Icons.stop_circle_outlined, size: 19),
              label: const Text('停止服务'),
            )
          else
            FilledButton.icon(
              key: const ValueKey('start'),
              onPressed: busy || edited ? null : () => _request('start'),
              icon: const Icon(Icons.play_arrow_rounded, size: 19),
              label: const Text('启动服务'),
            ),
          if (installed && !running && edited) ...[
            const SizedBox(height: 8),
            Text('请先保存或撤销网络设置。', style: caption),
          ],
          if (running)
            TextButton.icon(
              onPressed: busy ? null : () => _send('browser'),
              icon: const Icon(Icons.open_in_new, size: 16),
              label: const Text('在浏览器打开'),
            ),
          const Divider(height: 30),
          if (version.isNotEmpty)
            Row(
              children: [
                Text(installed ? '当前版本' : '安装包版本', style: caption),
                const Spacer(),
                Flexible(
                  child: Text(
                    'v$version',
                    style: const TextStyle(fontWeight: FontWeight.w600),
                  ),
                ),
              ],
            ),
          if (installed && (canUpgrade || rollback)) ...[
            const SizedBox(height: 8),
            if (canUpgrade)
              OutlinedButton(
                onPressed: busy || edited
                    ? null
                    : () => _confirm(
                        'upgrade',
                        '升级至 ${status.bundle}？',
                        running ? '升级会中断当前连接，请先结束正在进行的操作。' : '将使用此安装包升级本机服务。',
                        '确认升级',
                      ),
                child: Text('升级至 ${status.bundle}'),
              ),
            if (rollback)
              TextButton(
                onPressed: busy || edited
                    ? null
                    : () => _confirm(
                        'rollback',
                        '回退到上一版本？',
                        running ? '回退时会断开所有设备连接。' : '将切换到上一个服务端版本。',
                        '确认回退',
                      ),
                child: const Text('回退到上一版本'),
              ),
          ],
          const SizedBox(height: 14),
          _notice('最小化到托盘后服务继续运行，可从托盘返回窗口。'),
        ],
      ),
    );
  }

  Widget _service() => SingleChildScrollView(
    key: const ValueKey('settings'),
    padding: const EdgeInsets.fromLTRB(28, 20, 28, 24),
    child: Center(
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 960),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Expanded(
                  child: Text(
                    status.installed ? '本机服务' : '设置 CloudWork 服务端',
                    style: const TextStyle(
                      fontSize: 23,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
                IconButton(
                  tooltip: '刷新状态',
                  onPressed: busy ? null : () => _send('refresh'),
                  icon: const Icon(Icons.refresh_rounded, size: 21),
                ),
              ],
            ),
            if (status.error.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(top: 10),
                child: _notice(status.error, error: true),
              ),
            const SizedBox(height: 16),
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Expanded(flex: 11, child: _network()),
                const SizedBox(width: 18),
                Expanded(flex: 9, child: _controls()),
              ],
            ),
          ],
        ),
      ),
    ),
  );

  Widget _guide() {
    final ip = status.bind.isNotEmpty && status.bind != '0.0.0.0'
        ? status.bind
        : status.addresses.firstOrNull ?? '192.168.1.10';
    final tutorial = [
      (
        Icons.dns_outlined,
        '安装服务',
        '在这台电脑上运行 CloudWork',
        '在「本机服务」中设置监听地址和端口，选择「安装并启动」。服务启动后会自动打开管理工作台。',
        '登录时启动可按需开启。',
      ),
      (
        Icons.lan_outlined,
        '内网接入',
        '让另一台电脑找到服务端',
        '选择本机局域网 IPv4，在同一网络的客户端添加服务器。只向可信网络放行设备端口，不要将本机管理链接发给其他人。',
        '设备地址示例    wss://$ip:${status.device}/device',
      ),
      (
        Icons.verified_user_outlined,
        '核对身份',
        '确认连接的是这台服务器',
        '第一次连接时，在管理工作台打开「接入设备」，将服务器核对码与客户端显示的核对码逐组比对。',
        '完全一致后，再在客户端保存服务器。',
      ),
      (
        Icons.key_rounded,
        '接入密码',
        '绑定第一台设备',
        '在管理工作台选择「接入设备」→「新建接入密码」。在客户端选择已保存的服务器，输入接入密码完成长期绑定。',
        '连接后，可在「设备总览」查看设备。',
      ),
      (
        Icons.keyboard_arrow_down_rounded,
        '托盘运行',
        '把服务留在后台',
        '将窗口最小化到系统托盘，设备仍可连接。要修改地址或停止服务，请从托盘返回「本机服务」。',
        '随时点击顶部「教程」重新查看操作步骤。',
      ),
    ];
    final item = tutorial[step];
    final last = step == tutorial.length - 1;
    void done() => _navigate(status.running ? backTo : _Page.service);
    return LayoutBuilder(
      builder: (context, size) {
        final inset = size.maxHeight < 500 ? 20.0 : 34.0;
        return Center(
          child: SingleChildScrollView(
            padding: EdgeInsets.all(inset),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 850),
              child: _surface(
                Row(
                  children: [
                    SizedBox(
                      width: 190,
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          const Padding(
                            padding: EdgeInsets.only(left: 12, bottom: 18),
                            child: Text(
                              '入门指南',
                              style: TextStyle(
                                fontSize: 20,
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                          ),
                          for (var i = 0; i < tutorial.length; i++)
                            Padding(
                              padding: const EdgeInsets.symmetric(vertical: 3),
                              child: Semantics(
                                selected: i == step,
                                child: TextButton.icon(
                                  key: ValueKey('step-$i'),
                                  onPressed: () => setState(() => step = i),
                                  style: TextButton.styleFrom(
                                    foregroundColor: i == step
                                        ? colors.primary
                                        : colors.onSurfaceVariant,
                                    backgroundColor: i == step
                                        ? colors.primaryContainer
                                        : null,
                                    alignment: Alignment.centerLeft,
                                    minimumSize: const Size.fromHeight(41),
                                  ),
                                  icon: Icon(tutorial[i].$1, size: 19),
                                  label: Text(tutorial[i].$2),
                                ),
                              ),
                            ),
                        ],
                      ),
                    ),
                    const SizedBox(width: 22),
                    Expanded(
                      child: DecoratedBox(
                        decoration: BoxDecoration(
                          border: Border(
                            left: BorderSide(color: colors.outlineVariant),
                          ),
                        ),
                        child: Padding(
                          padding: EdgeInsets.fromLTRB(inset, 4, 8, 4),
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Row(
                                children: [
                                  Icon(
                                    item.$1,
                                    size: 29,
                                    color: colors.primary,
                                  ),
                                  const SizedBox(width: 12),
                                  Text(
                                    '${step + 1} / ${tutorial.length}',
                                    style: TextStyle(
                                      color: colors.primary,
                                      fontWeight: FontWeight.w600,
                                    ),
                                  ),
                                  const Spacer(),
                                  TextButton(
                                    onPressed: done,
                                    child: Text(
                                      status.installed ? '返回' : '跳过教程',
                                    ),
                                  ),
                                ],
                              ),
                              const SizedBox(height: 19),
                              Text(
                                item.$3,
                                style: const TextStyle(
                                  fontSize: 23,
                                  fontWeight: FontWeight.w600,
                                ),
                              ),
                              const SizedBox(height: 15),
                              Text(
                                item.$4,
                                style: const TextStyle(
                                  fontSize: 15,
                                  height: 1.65,
                                ),
                              ),
                              const SizedBox(height: 18),
                              Container(
                                width: double.infinity,
                                padding: const EdgeInsets.all(13),
                                decoration: BoxDecoration(
                                  color: colors.surfaceContainer,
                                  borderRadius: BorderRadius.circular(9),
                                ),
                                child: Text(item.$5, style: caption),
                              ),
                              const SizedBox(height: 24),
                              Row(
                                mainAxisAlignment: MainAxisAlignment.end,
                                children: [
                                  if (step > 0)
                                    TextButton(
                                      onPressed: () => setState(() => step--),
                                      child: const Text('上一步'),
                                    ),
                                  const SizedBox(width: 12),
                                  FilledButton(
                                    onPressed: last
                                        ? done
                                        : () => setState(() => step++),
                                    child: Text(last ? '完成' : '下一步'),
                                  ),
                                ],
                              ),
                            ],
                          ),
                        ),
                      ),
                    ),
                  ],
                ),
                padding: 24,
              ),
            ),
          ),
        );
      },
    );
  }
}
