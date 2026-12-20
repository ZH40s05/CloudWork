import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

typedef Message = Map<String, dynamic>;
const bridge = BasicMessageChannel<dynamic>(
  'cloudwork/panel',
  JSONMessageCodec(),
);
void main() => runApp(const CloudWork());

class CloudWork extends StatelessWidget {
  const CloudWork({super.key});
  ThemeData theme(Brightness b) {
    final dark = b == Brightness.dark;
    final colors =
        ColorScheme.fromSeed(
          seedColor: const Color(0xff245cde),
          brightness: b,
        ).copyWith(
          primary: dark ? const Color(0xffa9c6ff) : const Color(0xff215bdc),
          surface: dark ? const Color(0xff202530) : Colors.white,
        );
    return ThemeData(
      colorScheme: colors,
      brightness: b,
      fontFamily: 'Segoe UI',
      fontFamilyFallback: const ['Microsoft YaHei UI', 'Noto Sans CJK SC'],
      scaffoldBackgroundColor: dark
          ? const Color(0xff151923)
          : const Color(0xfff1f4fa),
      splashFactory: InkSparkle.splashFactory,
      tooltipTheme: const TooltipThemeData(
        waitDuration: Duration(milliseconds: 500),
      ),
      filledButtonTheme: FilledButtonThemeData(
        style: FilledButton.styleFrom(
          minimumSize: const Size(0, 44),
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(13),
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) => MaterialApp(
    debugShowCheckedModeBanner: false,
    theme: theme(Brightness.light),
    darkTheme: theme(Brightness.dark),
    home: const Panel(),
  );
}

class Panel extends StatefulWidget {
  const Panel({super.key});
  @override
  State<Panel> createState() => _PanelState();
}

class _PanelState extends State<Panel> {
  final address = TextEditingController();
  final more = MenuController();
  String mode = 'starting', machine = '', chosen = '', pending = '', error = '';
  String version = '';
  bool silentUpdate = false,
      foreground = false,
      cua = false,
      usb = false,
      usbReceive = false,
      bound = false,
      picking = false,
      scanning = false,
      failed = false,
      busy = false;
  List<String> urls = [];
  Map<String, String> history = {};
  Map<String, String> nearbyNames = {};
  String serverName = '';
  bool get live => mode == 'online' || mode == 'paused';
  bool get waiting => mode == 'retrying' || mode == 'connecting';
  ColorScheme get colors => Theme.of(context).colorScheme;
  Color get muted => colors.onSurfaceVariant;
  void send(String action, [Message fields = const {}]) {
    bridge.send({'action': action, ...fields});
  }

  @override
  void initState() {
    super.initState();
    bridge.setMessageHandler(receive);
    send('ready');
  }

  @override
  void dispose() {
    bridge.setMessageHandler(null);
    address.dispose();
    super.dispose();
  }

  void reset() {
    error = '';
  }

  void scan() {
    if (scanning) return;
    scanning = true;
    send('discover');
  }

  void servers() {
    setState(() {
      reset();
      picking = true;
      scan();
    });
  }

  Future<dynamic> receive(dynamic data) async {
    if (!mounted) return null;
    final m = Message.from(data);
    setState(() {
      switch (m['type']) {
        case 'status':
          mode = m['state'];
          foreground = m['foreground'] == true;
          version = m['version'] as String? ?? '';
          silentUpdate = m['silentUpdate'] == true;
          cua = m['cua'];
          usb = m['usb'] == true;
          usbReceive = m['usbReceive'] == true;
          bound = m['bound'];
          history = {
            for (final item in (m['history'] ?? []))
              item['url'] as String: item['name'] as String,
          };
          serverName = m['serverName'] ?? '';
          busy = false;
          error = '';
          if (bound) {
            chosen = m['host'];
            reset();
          }
        case 'info':
          machine = m['machine'];
        case 'pick':
          servers();
        case 'hidden':
          if (more.isOpen) more.close();
          reset();
          picking = false;
          address.clear();
          Navigator.of(context).popUntil((r) => r.isFirst);
        case 'servers':
          scanning = false;
          nearbyNames = Map<String, String>.from(m['names'] ?? {});
          failed = m['failed'] == true;
          urls = List<String>.from(m['urls']).toSet().toList();
        case 'address':
          if (picking) choose(m['url']);
        case 'invalidAddress':
          error = '地址无效，请检查主机名或 IP';
        case 'forgot':
          chosen = pending;
          pending = '';
          picking = false;
          reset();
        case 'error':
          busy = false;
          pending = '';
          error = m['text'];
      }
    });
    return null;
  }

  void changeUsb(bool on) {
    setState(() => busy = true);
    send('permissions', {'key': 'usb', 'value': on});
  }

  void changeUsbReceive(bool on) {
    if (on && !usb) return;
    setState(() => busy = true);
    send('permissions', {'key': 'usbReceive', 'value': on});
  }


  Future<void> removeServer(String url, {required bool paired}) async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(paired ? '移除服务器？' : '删除配对历史？'),
        content: Text(
          paired ? '$url\n将断开连接并移除本机配对，服务器上的设备记录保留。' : '$url\n仅删除本机历史记录。',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(ctx, true),
            child: Text(paired ? '移除' : '删除'),
          ),
        ],
      ),
    );
    if (!mounted || ok != true || busy) return;
    if (paired && (!bound || chosen != url)) return;
    setState(() {
      busy = true;
      pending = '';
      if (!paired && !bound && chosen == url) chosen = '';
    });
    send(paired ? 'removePair' : 'removeHistory', {'url': url});
  }

  Future<void> choose(String url) async {
    if (waiting || busy) return;
    if (bound && url != chosen) {
      final ok = await showDialog<bool>(
        context: context,
        builder: (ctx) => AlertDialog(
          title: const Text('切换服务器？'),
          content: Text('将断开当前配对，地址保留在配对历史中。\n$url'),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(ctx, false),
              child: const Text('取消'),
            ),
            FilledButton(
              onPressed: () => Navigator.pop(ctx, true),
              child: const Text('切换'),
            ),
          ],
        ),
      );
      if (!mounted || ok != true || waiting || busy) return;
      pending = url;
      send('switch', {'url': chosen});
    } else {
      chosen = url;
    }
    setState(() {
      reset();
      address.clear();
      picking = false;
    });
  }

  void connect() {
    if (chosen.isEmpty) {
      servers();
      return;
    }
    setState(() {
      busy = true;
      error = '';
    });
    send('connect', {'url': chosen});
  }

  Widget card(List<Widget> items) => Material(
    color: colors.surface,
    clipBehavior: Clip.antiAlias,
    borderRadius: BorderRadius.circular(20),
    child: Column(mainAxisSize: MainAxisSize.min, children: items),
  );
  Widget symbol(IconData icon, {bool active = true}) => Container(
    width: 40,
    height: 40,
    decoration: BoxDecoration(
      borderRadius: BorderRadius.circular(13),
      color: (active ? colors.primary : muted).withValues(alpha: .09),
    ),
    child: Icon(icon, color: active ? colors.primary : muted, size: 21),
  );
  Widget endpoint(
    String url,
    VoidCallback? tap, {
    bool tick = false,
    VoidCallback? remove,
  }) {
    final u = Uri.tryParse(url);
    final empty = url.isEmpty;
    final label = bound && chosen == url
        ? serverName
        : history[url] ?? nearbyNames[url] ?? '';
    return Tooltip(
      message: url,
      child: ListTile(
        contentPadding: const EdgeInsets.symmetric(horizontal: 16, vertical: 6),
        onTap: tap,
        leading: symbol(Icons.dns_rounded),
        title: Text(
          empty
              ? '选择服务器'
              : label.isNotEmpty
              ? label
              : u?.host ?? url,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600),
        ),
        subtitle: Text(
          empty
              ? '附近 · 手动添加'
              : label.isNotEmpty
              ? '${u?.host}:${u?.port}  ·  ${u?.scheme == 'wss' ? 'TLS' : '本机'}'
              : '${u?.scheme == 'wss' ? 'TLS' : '本机'}  ·  ${u?.port}',
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: TextStyle(fontSize: 12, color: muted),
        ),
        trailing: remove != null
            ? TextButton(
                onPressed: busy ? null : remove,
                child: Text(
                  tick && bound ? '移除' : '删除',
                  style: TextStyle(color: colors.error),
                ),
              )
            : Icon(
                tick ? Icons.check_circle_rounded : Icons.chevron_right_rounded,
                color: tick ? colors.primary : muted,
              ),
      ),
    );
  }

  Widget toggle(
    IconData icon,
    String title,
    String tip,
    bool value,
    String key, {
    bool enabled = true,
    Widget? subtitle,
    void Function(bool)? change,
  }) {
    final active = enabled && !busy && mode != 'starting';
    return Tooltip(
      message: tip,
      child: SwitchListTile(
        secondary: Icon(
          icon,
          size: 21,
          color: enabled ? muted : colors.outline,
        ),
        title: Text(
          title,
          style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w500),
        ),
        subtitle: subtitle,
        value: value,
        onChanged: active
            ? (v) {
                if (change != null) return change(v);
                setState(() => busy = true);
                send('permissions', {'key': key, 'value': v});
              }
            : null,
      ),
    );
  }

  Widget note(String text) => Padding(
    padding: const EdgeInsets.symmetric(vertical: 12),
    child: Text(
      error.isEmpty ? text : error,
      style: TextStyle(
        color: error.isEmpty ? muted : colors.error,
        fontSize: 12.5,
      ),
      textAlign: TextAlign.center,
    ),
  );
  Widget windowButton({required bool close}) {
    final hover = close ? const Color(0xffcf3246) : muted.withValues(alpha: .1);
    return IconButton(
      tooltip: close ? '收起到托盘' : '最小化',
      onPressed: () => send(close ? 'hide' : 'minimize'),
      style: ButtonStyle(
        minimumSize: const WidgetStatePropertyAll(Size(34, 34)),
        padding: const WidgetStatePropertyAll(EdgeInsets.zero),
        shape: WidgetStatePropertyAll(
          RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
        ),
        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
        overlayColor: const WidgetStatePropertyAll(Colors.transparent),
        foregroundColor: WidgetStateProperty.resolveWith(
          (s) =>
              close && s.contains(WidgetState.hovered) ? Colors.white : muted,
        ),
        backgroundColor: WidgetStateProperty.resolveWith(
          (s) =>
              s.contains(WidgetState.hovered) || s.contains(WidgetState.pressed)
              ? hover
              : null,
        ),
      ),
      icon: Icon(close ? Icons.close_rounded : Icons.remove_rounded, size: 18),
    );
  }

  Widget header({
    Widget? leading,
    required Widget title,
    required Widget action,
  }) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(14, 8, 10, 8),
      child: Row(
        children: [
          if (leading != null) leading,
          Expanded(
            child: GestureDetector(
              behavior: HitTestBehavior.opaque,
              onPanStart: (_) => send('drag'),
              child: SizedBox(
                height: 56,
                child: Align(alignment: Alignment.centerLeft, child: title),
              ),
            ),
          ),
          action,
          Container(
            width: 1,
            height: 16,
            margin: const EdgeInsets.only(right: 5),
            color: colors.outlineVariant,
          ),
          windowButton(close: false),
          windowButton(close: true),
        ],
      ),
    );
  }

  Widget moreMenu() {
    const menuWidth = 180.0;
    const inset = 6.0;
    final itemStyle = MenuItemButton.styleFrom(
      minimumSize: const Size(menuWidth - 2 * inset, 38),
      padding: const EdgeInsets.symmetric(horizontal: 12),
      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
      foregroundColor: colors.onSurface,
      overlayColor: colors.primary,
    );
    Widget item(String action, String label, {bool? checked}) {
      return MenuItemButton(
        style: itemStyle,
        onPressed: () =>
            checked == null ? send(action) : send(action, {'value': !checked}),
        trailingIcon: checked == true
            ? Icon(Icons.check_rounded, size: 19, color: colors.primary)
            : null,
        child: Semantics(checked: checked, child: Text(label)),
      );
    }

    return MenuAnchor(
      controller: more,
      consumeOutsideTap: true,
      alignmentOffset: const Offset(-menuWidth / 2, 4),
      style: MenuStyle(
        alignment: AlignmentDirectional.bottomCenter,
        backgroundColor: WidgetStatePropertyAll(colors.surface),
        padding: const WidgetStatePropertyAll(EdgeInsets.all(inset)),
        shape: WidgetStatePropertyAll(
          RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(14),
            side: BorderSide(
              color: colors.outlineVariant.withValues(alpha: .55),
            ),
          ),
        ),
      ),
      menuChildren: [
        if (bound) item('forget', '移除服务器…'),
        item('update', '检查更新'),
        item('silentUpdate', '自动静默更新', checked: silentUpdate),
        item('check', '桌面自检'),
      ],
      builder: (_, menu, _) => IconButton(
        tooltip: '更多',
        icon: const Icon(Icons.more_horiz),
        onPressed: () => menu.isOpen ? menu.close() : menu.open(),
      ),
    );
  }

  Widget home() {
    final paused = mode == 'paused';
    final label = mode == 'starting'
        ? '启动中'
        : paused
        ? '已暂停'
        : live
        ? '已连接'
        : waiting
        ? (mode == 'retrying' ? '重连中' : '连接中')
        : '未连接';
    final color = paused
        ? Colors.orange
        : live
        ? (colors.brightness == Brightness.light
              ? const Color(0xff087c5d)
              : Colors.tealAccent)
        : waiting
        ? colors.primary
        : muted;
    final enabled = mode != 'starting' && !busy;
    return Column(
      children: [
        header(
          title: Row(
            children: [
              Container(
                width: 38,
                height: 38,
                decoration: BoxDecoration(
                  borderRadius: BorderRadius.circular(14),
                  gradient: const LinearGradient(
                    colors: [Color(0xff598fff), Color(0xff1545d4)],
                    begin: Alignment.topLeft,
                    end: Alignment.bottomRight,
                  ),
                ),
                child: const Icon(
                  Icons.cloud_outlined,
                  color: Colors.white,
                  size: 27,
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    const Text(
                      'CloudWork',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 18,
                        fontWeight: FontWeight.w700,
                        letterSpacing: -.65,
                      ),
                    ),
                    Text(
                      machine,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(fontSize: 12, color: muted),
                    ),
                  ],
                ),
              ),
              AnimatedContainer(
                duration: const Duration(milliseconds: 180),
                padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 5),
                decoration: BoxDecoration(
                  color: color.withValues(alpha: .10),
                  borderRadius: BorderRadius.circular(22),
                ),
                child: Row(
                  children: [
                    Icon(Icons.circle, size: 8, color: color),
                    const SizedBox(width: 6),
                    Text(
                      label,
                      style: TextStyle(
                        color: color,
                        fontWeight: FontWeight.w600,
                        fontSize: 12,
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
          action: moreMenu(),
        ),
        Expanded(
          child: ListView(
            padding: const EdgeInsets.fromLTRB(16, 0, 16, 4),
            children: [
              card([
                endpoint(chosen, busy || (waiting && !bound) ? null : servers),
                if (waiting) const LinearProgressIndicator(minHeight: 2),
                Padding(
                  padding: const EdgeInsets.fromLTRB(14, 4, 14, 14),
                  child: Row(
                    children: [
                      Expanded(
                        child: FilledButton.icon(
                          onPressed: !enabled
                              ? null
                              : waiting
                              ? () => send('disconnect')
                              : live
                              ? () => send(paused ? 'resume' : 'pause')
                              : connect,
                          icon: Icon(
                            waiting
                                ? Icons.close
                                : live
                                ? (paused
                                      ? Icons.play_arrow_rounded
                                      : Icons.pause_rounded)
                                : Icons.power_settings_new_rounded,
                            size: 19,
                          ),
                          label: Text(
                            waiting
                                ? '取消'
                                : live
                                ? (paused ? '恢复' : '暂停')
                                : chosen.isEmpty
                                ? '查找服务器'
                                : '连接',
                          ),
                        ),
                      ),
                      if (live) ...[
                        const SizedBox(width: 10),
                        FilledButton.tonal(
                          onPressed: enabled ? () => send('disconnect') : null,
                          child: Text(
                            '断开',
                            style: TextStyle(color: colors.error),
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
              ]),
              const SizedBox(height: 14),
              card([
                toggle(
                  Icons.desktop_windows_outlined,
                  'CUA 桌面控制',
                  '允许查看窗口、截图和操作桌面。关闭后仍可使用终端。',
                  cua,
                  'cua',
                  enabled: !waiting,
                ),
                Padding(
                  padding: const EdgeInsets.only(left: 24),
                  child: toggle(
                    Icons.open_in_new_rounded,
                    '允许前台操作',
                    '允许激活窗口和使用系统键鼠。关闭时仅允许后台操作，应用仍可能弹窗。',
                    cua && foreground,
                    'foreground',
                    enabled: cua && !waiting,
                  ),
                ),
                Divider(
                  height: 1,
                  indent: 56,
                  endIndent: 16,
                  color: colors.outlineVariant.withValues(alpha: .45),
                ),
                toggle(
                  Icons.usb_rounded,
                  'USB 重定向',
                  '允许本机共享 USB/IP 设备。接收远端设备可单独控制。',
                  usb,
                  'usb',
                  enabled: !waiting,
                  change: changeUsb,
                 ),
                Padding(
                  padding: const EdgeInsets.only(left: 24),
                  child: toggle(
                    Icons.download_rounded,
                    '允许接受远端设备',
                    '允许其他已授权设备将 USB/IP 设备重定向到本机。关闭总开关时暂停接收，选择会记忆。',
                    usb && usbReceive,
                    'usbReceive',
                    enabled: usb && !waiting,
                    change: changeUsbReceive,
                  ),
                ),
              ]),
              note(
                live
                    ? '断开后将取消登录自启'
                    : waiting
                    ? ''
                    : '连接即允许执行终端命令，并在登录时自动连接。',
              ),
            ],
          ),
        ),
        if (version.isNotEmpty)
          Padding(
            padding: const EdgeInsets.only(bottom: 8),
            child: Text(
              'v$version',
              style: TextStyle(fontSize: 11, color: muted),
            ),
          ),
      ],
    );
  }

  Widget picker() {
    final past = history.keys.where((u) => u != chosen).toList();
    final nearby = urls
        .where((u) => u != chosen && !history.containsKey(u))
        .toList();
    return Column(
      children: [
        header(
          leading: IconButton(
            tooltip: '返回',
            icon: const Icon(Icons.arrow_back_rounded),
            onPressed: () => setState(() {
              picking = false;
              reset();
            }),
          ),
          title: const Text(
            '服务器',
            style: TextStyle(fontWeight: FontWeight.bold),
          ),
          action: IconButton(
            tooltip: '刷新',
            onPressed: scanning ? null : () => setState(scan),
            icon: const Icon(Icons.refresh_rounded),
          ),
        ),
        if (scanning) const LinearProgressIndicator(minHeight: 2),
        Expanded(
          child: ListView(
            padding: const EdgeInsets.symmetric(horizontal: 18),
            children: [
              if (chosen.isNotEmpty) ...[
                noteLabel(bound ? '已配对' : '已选择'),
                card([
                  endpoint(
                    chosen,
                    () => choose(chosen),
                    tick: true,
                    remove: bound || history.containsKey(chosen)
                        ? () => removeServer(chosen, paired: bound)
                        : null,
                  ),
                ]),
              ],
              if (past.isNotEmpty) ...[
                noteLabel('配对历史'),
                card([
                  for (final url in past)
                    endpoint(
                      url,
                      () => choose(url),
                      remove: () => removeServer(url, paired: false),
                    ),
                ]),
              ],
              noteLabel('附近   ${nearby.length}'),
              if (nearby.isNotEmpty)
                card([
                  for (final url in nearby) endpoint(url, () => choose(url)),
                ])
              else if (!scanning)
                Center(
                  child: Text(
                    failed ? '发现失败，请手动添加' : '未发现其他服务器',
                    style: TextStyle(color: muted),
                  ),
                ),
            ],
          ),
        ),
        if (error.isNotEmpty) note(''),
        Padding(
          padding: const EdgeInsets.all(18),
          child: Row(
            children: [
              Expanded(
                child: TextField(
                  controller: address,
                  decoration: InputDecoration(
                    hintText: 'IP 或主机名',
                    filled: true,
                    fillColor: colors.surface,
                    isDense: true,
                    border: OutlineInputBorder(
                      borderRadius: BorderRadius.circular(14),
                      borderSide: BorderSide.none,
                    ),
                  ),
                  onSubmitted: (_) => add(),
                ),
              ),
              const SizedBox(width: 10),
              FilledButton(onPressed: add, child: const Text('添加')),
            ],
          ),
        ),
      ],
    );
  }

  void add() => send('address', {'url': address.text});
  Widget noteLabel(String s) => Padding(
    padding: const EdgeInsets.fromLTRB(6, 12, 0, 8),
    child: Text(
      s,
      style: TextStyle(fontWeight: FontWeight.w600, color: muted),
    ),
  );
  @override
  Widget build(BuildContext context) => CallbackShortcuts(
    bindings: {
      const SingleActivator(LogicalKeyboardKey.escape): () {
        if (more.isOpen) {
          more.close();
        } else if (picking) {
          setState(() {
            picking = false;
            reset();
          });
        } else {
          send('hide');
        }
      },
    },
    child: Focus(
      autofocus: true,
      child: Scaffold(body: picking ? picker() : home()),
    ),
  );
}
