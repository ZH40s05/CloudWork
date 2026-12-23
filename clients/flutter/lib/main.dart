import 'dart:async';
import 'dart:math' as math;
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
          seedColor: const Color(0xff2164f5),
          brightness: b,
        ).copyWith(
          primary: dark ? const Color(0xff387df9) : const Color(0xff2363f3),
          onPrimary: Colors.white,
          onSurface: dark ? const Color(0xfff4f5f7) : const Color(0xff1c2027),
          onSurfaceVariant: dark
              ? const Color(0xffa6abb3)
              : const Color(0xff717a8a),
          surface: dark ? const Color(0xff202123) : Colors.white,
          surfaceContainer: dark
              ? const Color(0xff2f3135)
              : const Color(0xfff2f4f7),
          outlineVariant: dark
              ? const Color(0xff36383c)
              : const Color(0xffe5e9ef),
        );
    return ThemeData(
      colorScheme: colors,
      brightness: b,
      fontFamily: 'Segoe UI',
      fontFamilyFallback: const ['Microsoft YaHei UI', 'Noto Sans CJK SC'],
      scaffoldBackgroundColor: colors.surface,
      splashFactory: NoSplash.splashFactory,
      tooltipTheme: const TooltipThemeData(
        waitDuration: Duration(milliseconds: 500),
      ),
      filledButtonTheme: FilledButtonThemeData(
        style: FilledButton.styleFrom(
          minimumSize: const Size(0, 36),
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(9)),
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
  final password = TextEditingController();
  String pin = '', pairedUrl = '';
  int expiresAt = 0;
  bool master = true, ssh = true, temporary = false, assisting = false;
  bool visible = true, guestShare = false, guestReceive = false;
  bool maximized = false;
  bool previewReady = false;
  int viewers = 0;
  bool get tight => previewReady && MediaQuery.sizeOf(context).height < 475;
  String guestMode = 'full';
  bool? shareReady, receiveReady;
  bool get draft => idle && assisting;
  bool get guest => temporary || draft;
  bool get restricted => !guest && (!master || !ssh);
  String get desktop => draft
      ? guestMode
      : !cua
      ? 'terminal'
      : foreground
      ? 'full'
      : 'background';
  bool get approving => mode == 'waiting';
  bool get idle => mode == 'offline';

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
    password.dispose();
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
    if (temporary || busy) return;
    password.clear();
    setState(() {
      reset();
      picking = true;
      scan();
    });
  }

  Future<dynamic> receive(dynamic data) async {
    if (!mounted) return null;
    final m = Message.from(data);
    if (m['type'] == 'pulse') return null;
    setState(() {
      switch (m['type']) {
        case 'window':
          maximized = m['maximized'] == true;
        case 'visibility':
          visible = m['visible'] == true;
          if (!visible) password.clear();
        case 'status':
          shareReady = m['usbExportReady'] as bool?;
          receiveReady = m['usbReady'] as bool?;
          final previous = temporary;
          mode = m['state'];
          temporary = m['temporary'] == true || approving;
          pin = approving ? m['pin'] as String? ?? '' : '';
          expiresAt = temporary ? m['expiresAt'] as int? ?? 0 : 0;
          master = m['master'] != false;
          ssh = m['ssh'] != false;
          final preview = m['preview'];
          previewReady =
              mode == 'online' && master && ssh && preview?['supported'] == true;
          viewers = previewReady ? preview['viewers'] as int? ?? 0 : 0;
          foreground = m['foreground'] == true;
          version = m['version'] as String? ?? '';
          silentUpdate = m['silentUpdate'] == true;
          cua = m['cua'] != false;
          usb = m['usb'] == true;
          usbReceive = m['usbReceive'] == true;
          bound = !temporary && m['bound'] == true;
          if (!idle || bound) password.clear();
          if ((previous && !temporary) || (bound && live)) assisting = false;
          pairedUrl = bound ? m['host'] : '';
          if (temporary) {
            chosen = m['host'] ?? chosen;
            picking = false;
          } else if (bound && !assisting) {
            chosen = pairedUrl;
          } else if (previous && !bound) {
            chosen = '';
          }
          history = {
            for (final item in (m['history'] ?? []))
              item['url'] as String: item['name'] as String,
          };
          serverName = m['serverName'] ?? '';
          busy = false;
          error = '';
        case 'info':
          machine = m['machine'];
        case 'pick':
          servers();
        case 'hidden':
          password.clear();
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
          password.clear();
          assisting = false;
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
    if (waiting || temporary || busy) return;
    if (bound && !assisting && url != chosen) {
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

  void switchMode(bool next) {
    if (!idle || busy || next == assisting) return;
    setState(() {
      password.clear();
      reset();
      assisting = next;
      guestMode = 'full';
      guestShare = guestReceive = false;
      if (!next && bound) chosen = pairedUrl;
    });
  }

  void connect() {
    if (!idle || busy || restricted) return;
    if (chosen.isEmpty) {
      servers();
      return;
    }
    if (!assisting && !bound && password.text.length > 1024) {
      setState(() => error = '设备接入密码过长');
      return;
    }
    if (!assisting && !bound && password.text.trim().isEmpty) {
      setState(() => error = '请输入设备接入密码');
      return;
    }
    setState(() {
      busy = true;
      error = '';
    });
    send('connect', {
      'url': chosen,
      if (assisting) ...{
        'temporary': true,
        'mode': guestMode,
        'usb': guestShare,
        'usbReceive': guestReceive,
      },
      if (!assisting && !bound) 'password': password.text,
    });
    password.clear();
  }

  Widget card(List<Widget> items) => Material(
    color: colors.surface,
    clipBehavior: Clip.antiAlias,
    shape: RoundedRectangleBorder(
      borderRadius: BorderRadius.circular(10),
      side: BorderSide(color: colors.outlineVariant.withValues(alpha: .38)),
    ),
    child: Column(mainAxisSize: MainAxisSize.min, children: items),
  );
  Widget symbol(IconData icon) => Icon(icon, color: muted, size: 18);
  Widget endpoint(
    String url,
    VoidCallback? tap, {
    bool tick = false,
    VoidCallback? remove,
  }) {
    final u = Uri.tryParse(url);
    final empty = url.isEmpty;
    final label = (bound && pairedUrl == url) || (temporary && chosen == url)
        ? serverName
        : history[url] ?? nearbyNames[url] ?? '';
    return Tooltip(
      message: url,
      child: ListTile(
        contentPadding: const EdgeInsets.symmetric(horizontal: 12),
        dense: true,
        onTap: tap,
        leading: symbol(Icons.dns_outlined),
        title: Text(
          empty
              ? '选择服务器'
              : label.isNotEmpty
              ? label
              : u?.host ?? url,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600),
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
            : tap == null
            ? null
            : Icon(
                tick ? Icons.check_circle_rounded : Icons.chevron_right_rounded,
                color: tick ? colors.primary : muted,
              ),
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
  Widget windowButton(String action, String label, IconData icon) {
    final close = action == 'hide';
    final hover = close ? const Color(0xffcf3246) : muted.withValues(alpha: .1);
    return IconButton(
      tooltip: label,
      onPressed: () => send(action),
      style: ButtonStyle(
        fixedSize: const WidgetStatePropertyAll(Size.square(32)),
        minimumSize: const WidgetStatePropertyAll(Size.zero),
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
      icon: Icon(icon, size: action == 'maximize' ? 13 : 15),
    );
  }

  Widget header({
    Widget? leading,
    required Widget title,
    required Widget action,
  }) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(22, 4, 14, 4),
      child: Row(
        children: [
          if (leading != null) SizedBox(height: 44, child: leading),
          Expanded(
            child: GestureDetector(
              behavior: HitTestBehavior.opaque,
              onDoubleTap: () => send('maximize'),
              onPanStart: (_) => send('drag'),
              child: SizedBox(
                height: 44,
                child: Align(alignment: Alignment.centerLeft, child: title),
              ),
            ),
          ),
          SizedBox(height: 44, child: Center(widthFactor: 1, child: action)),
          windowButton('minimize', '最小化', Icons.remove_rounded),
          // Native Snap Layout hit-testing uses this 32dp button and 14dp end inset.
          windowButton(
            'maximize',
            maximized ? '还原' : '最大化',
            maximized ? Icons.filter_none_rounded : Icons.crop_square_rounded,
          ),
          windowButton('hide', '收起到托盘', Icons.close_rounded),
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
        if (bound && !assisting) item('forget', '移除服务器…'),
        item('update', '检查更新'),
        item('silentUpdate', '自动静默更新', checked: silentUpdate),
        item('check', '桌面自检'),
        item('checkUsb', '检查 USB 组件'),
        if (version.isNotEmpty)
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 6, horizontal: 12),
            child: Text(
              'v$version',
              style: TextStyle(fontSize: 12, color: muted),
            ),
          ),
      ],
      builder: (_, menu, _) => IconButton(
        tooltip: '更多',
        style: IconButton.styleFrom(
          fixedSize: const Size.square(31),
          minimumSize: Size.zero,
          padding: EdgeInsets.zero,
          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
          foregroundColor: muted,
        ),
        icon: const Icon(Icons.more_horiz, size: 17),
        onPressed: () => menu.isOpen ? menu.close() : menu.open(),
      ),
    );
  }

  Widget credentials() => Padding(
    padding: const EdgeInsets.only(bottom: 5),
    child: TextField(
      controller: password,
      style: const TextStyle(fontSize: 13),
      enabled: !busy,
      obscureText: true,
      enableSuggestions: false,
      autocorrect: false,
      enableIMEPersonalizedLearning: false,
      autofillHints: null,
      textInputAction: TextInputAction.done,
      onSubmitted: (_) => connect(),
      onChanged: (_) {
        if (error.isNotEmpty) setState(reset);
      },
      decoration: InputDecoration(
        contentPadding: const EdgeInsets.symmetric(
          horizontal: 10,
          vertical: 10,
        ),
        prefixIconConstraints: const BoxConstraints(minWidth: 38),
        hintText: '设备接入密码',
        prefixIcon: const Icon(Icons.lock_outline_rounded, size: 19),
        filled: true,
        fillColor: colors.surfaceContainer,
        isDense: true,
        border: OutlineInputBorder(
          borderRadius: BorderRadius.circular(9),
          borderSide: BorderSide.none,
        ),
        focusedBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(9),
          borderSide: BorderSide(color: colors.primary),
        ),
      ),
    ),
  );

  bool get paused => mode == "paused";
  Color get accent => colors.primary;
  Color get link =>
      colors.brightness == Brightness.dark ? const Color(0xff8bb7ff) : accent;
  Widget rule() =>
      Divider(height: 1, thickness: 1, color: colors.outlineVariant);
  String get label => switch (mode) {
    'online' => temporary ? '协助中' : '已连接',
    'paused' => '已暂停',
    'waiting' => '等待配对',
    'connecting' => '连接中',
    'retrying' => '重连中',
    'offline' => '未连接',
    _ => '启动中',
  };
  void change(String key, dynamic value) {
    if (busy || (!idle && !live) || restricted) return;
    setState(() {
      reset();
      if (draft) {
        switch (key) {
          case 'mode':
            guestMode = value;
          case 'usb':
            guestShare = value;
          case 'usbReceive':
            guestReceive = value;
        }
      } else {
        busy = true;
        send('permissions', {'key': key, 'value': value});
      }
    });
  }

  Future<void> trust() async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (c) => AlertDialog(
        title: const Text('允许终端访问？'),
        content: const Text(
          '旧设置禁止远程访问或 SSH。确认后，受信任的服务器将能以当前用户身份执行命令，并调整桌面与 USB 授权。$_monitorNotice',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(c),
            child: const Text('保留限制'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(c, true),
            child: const Text('我信任此服务器'),
          ),
        ],
      ),
    );
    if (mounted && restricted && ok == true && !busy) {
      setState(() => busy = true);
      send('acceptTrust');
    }
  }

  Widget controls() {
    final locked = busy || (!live && !idle) || restricted;
    final share = draft ? guestShare : usb,
        receive = draft ? guestReceive : usbReceive;
    final missing =
        live &&
        ((share && shareReady == false) || (receive && receiveReady == false));
    final hint = restricted
        ? '旧授权仍有效，需在本机确认后切换。'
        : switch (desktop) {
            'terminal' => '仅执行终端命令，不启动桌面控制。',
            'full' => '可操作前台键鼠和后台窗口，含 SSH 终端。',
            _ => '可操作后台窗口，含 SSH 终端。应用仍可能弹窗。',
          };
    const section = TextStyle(
      fontWeight: FontWeight.w600,
      fontSize: 13,
      height: 20 / 13,
    );
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (!idle) ...[
          const Text('桌面控制', style: section),
          const SizedBox(height: 8),
        ],
        _Tabs(
          names: const ['仅终端', '后台控制', '完整控制'],
          icons: const [
            Icons.terminal_rounded,
            Icons.layers_outlined,
            Icons.desktop_windows_outlined,
          ],
          color: accent,
          selected: const ['terminal', 'background', 'full'].indexOf(desktop),
          onSelect: locked
              ? null
              : (i) =>
                    change('mode', const ['terminal', 'background', 'full'][i]),
        ),
        SizedBox(height: idle ? 3 : 5),
        AnimatedSwitcher(
          duration: motion(context, 140),
          layoutBuilder: (current, old) => Stack(
            alignment: Alignment.centerLeft,
            children: [...old, ?current],
          ),
          child: Text(
            hint,
            key: ValueKey(hint),
            style: TextStyle(color: muted, fontSize: 12, height: 1.5),
          ),
        ),
        if (previewReady) ...[
          SizedBox(height: tight ? 0 : 6),
          Text(
            viewers > 0
                ? '屏幕共享中 · $viewers 人观看'
                : '主屏幕可按需观看',
            style: TextStyle(
              color: viewers > 0 ? colors.error : muted,
              fontSize: 12,
            ),
          ),
        ],
        SizedBox(
          height: idle
              ? 6
              : tight
              ? 6
              : previewReady
              ? 12
              : 24,
        ),
        if (!idle || bound || draft || chosen.isEmpty)
          Row(
            children: [
              const Text('USB 重定向', style: section),
              const SizedBox(width: 8),
              if (missing)
                Expanded(
                  child: Align(
                    alignment: Alignment.centerRight,
                    child: InkWell(
                      onTap: () => send('checkUsb'),
                      child: Text(
                        '${share && shareReady == false ? "共享" : ""}${receive && receiveReady == false ? "接收" : ""}组件未就绪 · 检查 USB 组件 ›',
                        style: TextStyle(color: link, fontSize: 12),
                      ),
                    ),
                  ),
                ),
            ],
          ),
        const SizedBox(height: 2),
        _Port(
          title: '共享本地 USB 设备',
          icon: Icons.north_east_rounded,
          value: share,
          accent: accent,
          change: locked ? null : () => change('usb', !share),
        ),
        rule(),
        _Port(
          title: '接收远端 USB 设备',
          icon: Icons.south_west_rounded,
          value: receive,
          accent: accent,
          change: locked ? null : () => change('usbReceive', !receive),
        ),
      ],
    );
  }

  static const _monitorNotice = '共享资源和网络状态，管理员可按需查看进程。';

  Widget actions() {
    final stop = waiting || approving;
    final confirm = restricted && !stop;
    final text = stop
        ? (approving ? '取消协助' : '取消')
        : live
        ? (paused ? '恢复控制' : '暂停控制')
        : confirm
        ? '确认旧授权'
        : chosen.isEmpty
        ? '查找服务器'
        : draft
        ? '生成协助码'
        : bound
        ? '连接'
        : '连接并绑定';
    final hint = approving
        ? '仅将协助码告诉信任的管理员。'
        : temporary
        ? '仅本次授权 · 结束后不自动重连'
        : restricted
        ? '旧版本的访问限制已保留。'
        : live
        ? '断开后将取消登录自启'
        : draft
        ? '仅向可信方提供协助码，对方可用你的身份执行 SSH 命令。\n$_monitorNotice'
        : waiting
        ? '正在建立安全连接…'
        : '连接将授权当前用户的 SSH 命令执行权并开启自启。\n$_monitorNotice';
    final notice = error.isNotEmpty
        ? error
        : !live
        ? hint
        : null;
    return Padding(
      padding: EdgeInsets.fromLTRB(
        22,
        0,
        22,
        live ? (MediaQuery.sizeOf(context).height - 428).clamp(12.0, 32.0) : 14,
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (live) rule(),
          if (notice != null)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 7),
              child: Tooltip(
                message: notice,
                child: Text(
                  notice,
                  textAlign: TextAlign.center,
                  maxLines: 4,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 12,
                    color: error.isNotEmpty ? colors.error : muted,
                  ),
                ),
              ),
            ),
          if (live && notice == null) const SizedBox(height: 16),
          Row(
            children: [
              Expanded(
                child: _Press(
                  child: FilledButton(
                    style: FilledButton.styleFrom(
                      backgroundColor: live ? colors.surfaceContainer : accent,
                      foregroundColor: live ? colors.onSurface : Colors.white,
                      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                      textStyle: const TextStyle(fontSize: 13),
                    ),
                    onPressed: stop
                        ? () => send('disconnect')
                        : live
                        ? () => send(paused ? 'resume' : 'pause')
                        : busy || mode == 'starting'
                        ? null
                        : confirm
                        ? trust
                        : connect,
                    child: Row(
                      mainAxisAlignment: MainAxisAlignment.center,
                      children: [
                        if (live) ...[
                          Icon(
                            paused
                                ? Icons.play_arrow_outlined
                                : Icons.pause_rounded,
                            size: 15,
                          ),
                          const SizedBox(width: 6),
                        ],
                        Text(text),
                      ],
                    ),
                  ),
                ),
              ),
              if (live) ...[
                const SizedBox(width: 9),
                Expanded(
                  child: _Press(
                    child: Tooltip(
                      message: temporary ? '结束后不自动重连' : '断开后将取消登录自启',
                      child: OutlinedButton(
                        style: OutlinedButton.styleFrom(
                          side: BorderSide(color: colors.outlineVariant),
                          shape: RoundedRectangleBorder(
                            borderRadius: BorderRadius.circular(9),
                          ),
                          foregroundColor: colors.onSurface,
                          minimumSize: const Size(0, 36),
                          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                          textStyle: const TextStyle(fontSize: 13),
                        ),
                        onPressed: () => send('disconnect'),
                        child: Text(temporary ? '结束协助' : '断开连接'),
                      ),
                    ),
                  ),
                ),
              ],
            ],
          ),
        ],
      ),
    );
  }

  Widget summary() {
    final u = Uri.tryParse(chosen);
    final name = (bound && pairedUrl == chosen) || temporary
        ? serverName
        : history[chosen] ?? nearbyNames[chosen] ?? '';
    final title = chosen.isEmpty
        ? '选择服务器'
        : name.isNotEmpty
        ? name
        : u?.host ?? chosen;
    final address = chosen.isEmpty
        ? '附近 · 手动添加'
        : '${u?.host}:${u?.port}   ·   ${u?.scheme == "wss" ? "TLS 加密" : "本机"}';
    final selectable = !busy && !temporary && (!waiting || bound);
    return Tooltip(
      message: chosen,
      child: InkWell(
        onTap: selectable ? servers : null,
        borderRadius: BorderRadius.circular(8),
        child: SizedBox(
          height: idle
              ? 58
              : tight
              ? 60
              : 76,
          child: Row(
            children: [
              Expanded(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      title,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: idle ? 17 : 20,
                        fontWeight: FontWeight.w600,
                        letterSpacing: -.55,
                        height: 1.3,
                      ),
                    ),
                    const SizedBox(height: 4),
                    Text(
                      address,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(color: muted, fontSize: 12, height: 1.4),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 10),
              Icon(
                Icons.circle,
                size: 7,
                color: live && !paused ? accent : muted,
              ),
              const SizedBox(width: 6),
              AnimatedSwitcher(
                duration: motion(context, 160),
                child: Text(
                  label,
                  key: ValueKey(label),
                  style: TextStyle(
                    fontSize: 12,
                    color: live && !paused ? link : muted,
                  ),
                ),
              ),
              if (selectable) ...[
                const SizedBox(width: 8),
                const Icon(Icons.chevron_right_rounded, size: 16),
              ],
            ],
          ),
        ),
      ),
    );
  }

  // Keep the native title bar edge to edge, independently of the control width.
  // Only the list scrolls: connection actions stay available in short windows.
  Widget panel(
    Widget titleBar,
    List<Widget> content, {
    double maxHeight = 466,
  }) => Column(
    children: [
      titleBar,
      Expanded(
        child: Center(
          child: ConstrainedBox(
            constraints: BoxConstraints(maxWidth: 580, maxHeight: maxHeight),
            child: Column(children: content),
          ),
        ),
      ),
    ],
  );

  Widget home() => panel(
    header(
      title: Row(
        children: [
          Container(
            width: 22,
            height: 22,
            decoration: BoxDecoration(
              color: accent,
              borderRadius: BorderRadius.circular(6),
            ),
            child: const Icon(
              Icons.cloud_upload_outlined,
              color: Colors.white,
              size: 16,
            ),
          ),
          const SizedBox(width: 7),
          Tooltip(
            message: '$machine  ·  v$version',
            child: const Text(
              'CloudWork',
              style: TextStyle(
                fontSize: 14,
                fontWeight: FontWeight.w600,
                letterSpacing: -.4,
              ),
            ),
          ),
        ],
      ),
      action: moreMenu(),
    ),
    [
      Expanded(
        child: ListView(
          padding: const EdgeInsets.symmetric(horizontal: 22),
          children: [
            if (idle)
              Padding(
                padding: const EdgeInsets.only(bottom: 1),
                child: _Tabs(
                  names: const ['长期绑定', '临时协助'],
                  icons: const [
                    Icons.link_rounded,
                    Icons.support_agent_rounded,
                  ],
                  selected: draft ? 1 : 0,
                  onSelect: busy ? null : (i) => switchMode(i == 1),
                  color: accent,
                ),
              ),
            summary(),
            if (idle && !assisting && !bound && chosen.isNotEmpty)
              credentials(),
            if (temporary && expiresAt > 0)
              _Countdown(
                pin: pin,
                until: expiresAt,
                approval: approving,
                visible: visible && !picking,
                color: accent,
              ),
            if (live && restricted)
              TextButton(
                onPressed: busy ? null : trust,
                child: const Text('确认旧授权'),
              ),
            if (approving)
              Padding(
                padding: const EdgeInsets.all(18),
                child: Text(
                  "请等待管理员输入协助码。批准后即可使用 SSH 终端和所选控制权限。",
                  textAlign: TextAlign.center,
                  style: TextStyle(color: muted),
                ),
              ),
            if (!approving) ...[
              SizedBox(
                height: idle
                    ? 6
                    : temporary || restricted || tight
                    ? 0
                    : 14,
              ),
              controls(),
            ],
          ],
        ),
      ),
      actions(),
    ],
  );
  Widget picker() {
    final past = history.keys.where((u) => u != chosen).toList();
    final nearby = urls
        .where((u) => u != chosen && !history.containsKey(u))
        .toList();
    return panel(
      header(
        leading: IconButton(
          tooltip: '返回',
          icon: const Icon(Icons.arrow_back_rounded),
          onPressed: () => setState(() {
            picking = false;
            reset();
          }),
        ),
        title: const Text('服务器', style: TextStyle(fontWeight: FontWeight.bold)),
        action: IconButton(
          tooltip: '刷新',
          onPressed: scanning ? null : () => setState(scan),
          icon: const Icon(Icons.refresh_rounded),
        ),
      ),
      [
        if (scanning) const LinearProgressIndicator(minHeight: 2),
        Expanded(
          child: ListView(
            padding: const EdgeInsets.symmetric(horizontal: 22),
            children: [
              if (chosen.isNotEmpty) ...[
                noteLabel(bound && !assisting ? '已配对' : '已选择'),
                card([
                  endpoint(
                    chosen,
                    () => choose(chosen),
                    tick: true,
                    remove: !assisting && (bound || history.containsKey(chosen))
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
                  for (final (index, url) in nearby.indexed)
                    _Rise(
                      key: ValueKey(url),
                      index: index,
                      child: endpoint(url, () => choose(url)),
                    ),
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
          padding: const EdgeInsets.all(22),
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
      maxHeight: 720,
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

      child: TickerMode(
        enabled: visible,
        child: Scaffold(
          body: AnimatedSwitcher(
            duration: motion(context, 240),
            switchInCurve: Curves.easeOutCubic,
            switchOutCurve: Curves.easeInCubic,
            transitionBuilder: (child, animation) => FadeTransition(
              opacity: animation,
              child: SlideTransition(
                position: Tween(
                  begin: const Offset(.055, 0),
                  end: Offset.zero,
                ).animate(animation),
                child: child,
              ),
            ),
            layoutBuilder: (child, old) => Stack(
              fit: StackFit.expand,
              children: [
                for (final w in old) IgnorePointer(child: w),
                ?child,
              ],
            ),
            child: KeyedSubtree(
              key: ValueKey(picking),
              child: picking ? picker() : home(),
            ),
          ),
        ),
      ),
    ),
  );
}

Duration motion(BuildContext c, int ms) => MediaQuery.disableAnimationsOf(c)
    ? Duration.zero
    : Duration(milliseconds: ms);

class _Press extends StatefulWidget {
  const _Press({required this.child});
  final Widget child;
  @override
  State<_Press> createState() => _PressState();
}

class _PressState extends State<_Press> {
  bool down = false, over = false;
  @override
  Widget build(BuildContext context) => MouseRegion(
    onEnter: (_) => setState(() => over = true),
    onExit: (_) => setState(() => over = false),
    child: Listener(
      onPointerDown: (_) => setState(() => down = true),
      onPointerUp: (_) => setState(() => down = false),
      onPointerCancel: (_) => setState(() => down = false),
      child: AnimatedScale(
        duration: motion(context, 160),
        curve: Curves.easeOutCubic,
        scale: down
            ? .96
            : over
            ? 1.012
            : 1,
        child: widget.child,
      ),
    ),
  );
}

class _Tabs extends StatelessWidget {
  const _Tabs({
    required this.names,
    required this.icons,
    required this.color,
    required this.onSelect,
    required this.selected,
  });
  final List<String> names;
  final List<IconData> icons;
  final Color color;
  final int selected;
  final ValueChanged<int>? onSelect;
  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return AnimatedContainer(
      duration: motion(context, 240),
      padding: const EdgeInsets.all(3),
      decoration: BoxDecoration(
        color: scheme.surfaceContainer,
        borderRadius: BorderRadius.circular(10),
      ),
      child: Stack(
        children: [
          Positioned.fill(
            child: AnimatedAlign(
              duration: motion(context, 190),
              curve: Curves.easeOutCubic,
              alignment: Alignment(2 * selected / (names.length - 1) - 1, 0),
              child: FractionallySizedBox(
                widthFactor: 1 / names.length,
                heightFactor: 1,
                child: DecoratedBox(
                  decoration: BoxDecoration(
                    color: color,
                    borderRadius: BorderRadius.circular(8),
                  ),
                ),
              ),
            ),
          ),
          Row(
            children: [
              for (int i = 0; i < names.length; i++)
                Expanded(
                  child: Semantics(
                    selected: i == selected,
                    child: _Press(
                      child: TextButton.icon(
                        style: TextButton.styleFrom(
                          foregroundColor: i == selected
                              ? Colors.white
                              : scheme.onSurfaceVariant,
                          minimumSize: const Size(0, 30),
                          padding: const EdgeInsets.symmetric(horizontal: 3),
                          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                          textStyle: const TextStyle(
                            fontSize: 13,
                            fontWeight: FontWeight.w500,
                          ),
                        ),
                        onPressed: onSelect == null ? null : () => onSelect!(i),
                        icon: Icon(icons[i], size: 14),
                        label: Text(names[i]),
                      ),
                    ),
                  ),
                ),
            ],
          ),
        ],
      ),
    );
  }
}

class _Port extends StatelessWidget {
  const _Port({
    required this.title,
    required this.icon,
    required this.value,
    required this.accent,
    required this.change,
  });
  final String title;
  final IconData icon;
  final bool value;
  final Color accent;
  final VoidCallback? change;
  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final muted = colors.onSurfaceVariant;
    return Semantics(
      toggled: value,
      enabled: change != null,
      child: InkWell(
        onTap: change,
        child: SizedBox(
          height: 40,
          child: Row(
            children: [
              Icon(icon, size: 17, color: muted),
              const SizedBox(width: 10),
              Expanded(
                child: Text(
                  title,
                  style: TextStyle(
                    fontWeight: FontWeight.w500,
                    fontSize: 13,
                    color: change == null ? muted : colors.onSurface,
                  ),
                ),
              ),
              AnimatedContainer(
                duration: motion(context, 220),
                width: 34,
                height: 20,
                padding: const EdgeInsets.all(3),
                decoration: BoxDecoration(
                  borderRadius: BorderRadius.circular(13),
                  color: value ? accent : muted.withValues(alpha: .55),
                ),
                child: AnimatedAlign(
                  duration: motion(context, 180),
                  curve: Curves.easeOutCubic,
                  alignment: value
                      ? Alignment.centerRight
                      : Alignment.centerLeft,
                  child: Container(
                    width: 14,
                    height: 14,
                    decoration: BoxDecoration(
                      shape: BoxShape.circle,
                      color: Colors.white,
                    ),
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _Rise extends StatelessWidget {
  const _Rise({super.key, required this.index, required this.child});
  final int index;
  final Widget child;
  @override
  Widget build(BuildContext context) => TweenAnimationBuilder<double>(
    duration: motion(context, 360),
    curve: Interval(math.min(index, 5) * .08, 1, curve: Curves.easeOutCubic),
    tween: Tween(begin: 0, end: 1),
    builder: (_, v, w) => Opacity(
      opacity: v,
      child: Transform.translate(offset: Offset(0, 10 * (1 - v)), child: w),
    ),
    child: child,
  );
}

class _Countdown extends StatefulWidget {
  const _Countdown({
    required this.pin,
    required this.until,
    required this.approval,
    required this.visible,
    required this.color,
  });
  final int until;
  final String pin;
  final bool approval, visible;
  final Color color;
  @override
  State<_Countdown> createState() => _CountdownState();
}

class _CountdownState extends State<_Countdown> {
  Timer? timer;
  int get seconds => math.max(
    0,
    ((widget.until - DateTime.now().millisecondsSinceEpoch) / 1000).ceil(),
  );
  void schedule() {
    timer?.cancel();
    if (!widget.visible || seconds == 0) return;
    timer = Timer.periodic(const Duration(seconds: 1), (t) {
      if (seconds <= 0) t.cancel();
      setState(() {});
    });
  }

  @override
  void initState() {
    super.initState();
    schedule();
  }

  @override
  void didUpdateWidget(_Countdown old) {
    super.didUpdateWidget(old);
    if (old.until != widget.until || old.visible != widget.visible) schedule();
  }

  @override
  void dispose() {
    timer?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final n = seconds;
    final pin = widget.pin;
    final ratio = (n / (widget.approval ? 180 : 3600)).clamp(0.0, 1.0);
    final time =
        '${(n ~/ 60).toString().padLeft(2, '0')}:${(n % 60).toString().padLeft(2, '0')}';
    return Padding(
      padding: const EdgeInsets.only(bottom: 10),
      child: Column(
        children: [
          if (widget.approval && n > 0 && pin.length == 6)
            _Rise(
              key: ValueKey(widget.until),
              index: 0,
              child: Text(
                '${pin.substring(0, 3)} ${pin.substring(3)}',
                style: TextStyle(
                  color: widget.color,
                  fontFeatures: const [FontFeature.tabularFigures()],
                  fontSize: 36,
                  fontWeight: FontWeight.w600,
                  letterSpacing: 5,
                ),
              ),
            ),
          Row(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              SizedBox.square(
                dimension: 16,
                child: TweenAnimationBuilder<double>(
                  duration: motion(context, 800),
                  tween: Tween(end: ratio),
                  builder: (_, value, _) => CircularProgressIndicator(
                    value: value,
                    strokeWidth: 2,
                    backgroundColor: widget.color.withValues(alpha: .12),
                    color: widget.color,
                  ),
                ),
              ),
              const SizedBox(width: 9),
              Text(
                n == 0
                    ? '已过期'
                    : widget.approval
                    ? '$time 后失效'
                    : '剩余 $time · 仅本次协助',
                style: TextStyle(
                  color: widget.color,
                  fontFeatures: const [FontFeature.tabularFigures()],
                  fontSize: 13,
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}
