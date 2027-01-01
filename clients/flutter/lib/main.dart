import 'dart:async';
import 'dart:io';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

typedef Message = Map<String, dynamic>;
const bridge = BasicMessageChannel<dynamic>(
  'cloudwork/panel',
  JSONMessageCodec(),
);
void main() => runApp(
  CloudWork(
    localAppData: Platform.isWindows
        ? Platform.environment['LOCALAPPDATA']
        : null,
  ),
);

class CloudWork extends StatelessWidget {
  const CloudWork({super.key, this.localAppData});
  final String? localAppData;
  ThemeData theme(Brightness b) {
    final dark = b == Brightness.dark;
    final colors =
        ColorScheme.fromSeed(
          seedColor: const Color(0xff2164f5),
          brightness: b,
        ).copyWith(
          primary: dark ? const Color(0xff2a6de1) : const Color(0xff2363f3),
          onPrimary: Colors.white,
          onSurface: dark ? const Color(0xfff4f5f7) : const Color(0xff1c2027),
          onSurfaceVariant: dark
              ? const Color(0xffa6abb3)
              : const Color(0xff606a7b),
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
    home: Panel(localAppData: localAppData),
  );
}

class Panel extends StatefulWidget {
  const Panel({super.key, this.localAppData});
  final String? localAppData;
  @override
  State<Panel> createState() => _PanelState();
}

enum _Screen {
  servers,
  manual,
  verify,
  authorize,
  session,
  settings,
  browser,
  guide,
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
  bool get tight {
    final height = MediaQuery.sizeOf(context).height;
    return (previewReady && height < 475) ||
        (showBrowser && showUsb && height < 510);
  }

  String guestMode = 'full';
  bool? shareReady, receiveReady;
  String usbIssue = '';
  bool usbMaintaining = false, receiverFailed = false;
  int usbCleanupIssues = 0;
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

  _Screen screen = _Screen.servers, beforeSettings = _Screen.servers;
  _Screen beforeBrowser = _Screen.settings;
  int guideStep = 0;
  File? guideMarker;
  String mode = 'starting', machine = '', chosen = '', error = '';
  bool get paired => bound && chosen == pairedUrl;
  bool get replacing => bound && !paired && !assisting;
  String version = '', devBuild = '';
  bool dev = false;
  bool portable = false, usbAvailable = true, login = false, canUpdate = true;
  bool get showUsb => !dev && usbAvailable;
  Message browser = {};
  String preferredBrowser = 'chrome';
  String? pendingRequest;
  BuildContext? promptContext;
  bool allowAccessRequests = true,
      silentUpdate = false,
      foreground = false,
      cua = false,
      usb = false,
      usbReceive = false,
      bound = false,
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
    requestTimeout?.cancel();
    scanTimeout?.cancel();
    password.dispose();
    address.dispose();
    super.dispose();
  }

  void reset() {
    error = '';
  }

  // Discovery never supplies credentials or authorizes an endpoint. A row is
  // informational only: selecting it always requests a fresh ticket.
  final rowStates = <String, String>{};
  final rowRequests = <int, String>{};
  int serial = 0;
  int? activeId;
  String operation = '', target = '', confirmation = '';
  bool fromManual = false;
  String? submitted;
  bool hiddenDuringAttempt = false;
  Timer? requestTimeout;
  Timer? scanTimeout;
  Message result = {};
  bool get committing => activeId != null && operation != 'probe';
  bool get onList => screen == _Screen.servers;
  bool get currentSession => !idle && mode != 'starting';
  bool known(String url) => pairedUrl == url || history.containsKey(url);

  void checkRows() {
    if (!onList || !visible || mode == 'starting') return;
    final rows = {if (bound) pairedUrl, ...history.keys, ...urls};
    rowStates.removeWhere((url, _) => !rows.contains(url));
    rowRequests.removeWhere((_, url) => !rows.contains(url));
    for (final url in rows) {
      if (rowRequests.length >= 4) break;
      if (url == pairedUrl && currentSession) continue;
      if (rowStates.containsKey(url) || rowRequests.containsValue(url))
        continue;
      rowRequests[++serial] = url;
      send('probe', {'url': url, 'requestId': serial});
    }
  }

  void scan() {
    if (scanning || mode == 'starting' || !visible) return;
    scanning = true;
    failed = false;
    scanTimeout?.cancel();
    scanTimeout = Timer(const Duration(seconds: 12), () {
      if (!mounted || !scanning) return;
      setState(() {
        scanning = false;
        failed = true;
        rowRequests.clear();
      });
    });
    send('discover');
    rowRequests.clear();
    rowStates.clear();
    checkRows();
  }

  void navigate(_Screen next, {bool refresh = false}) {
    password.clear();
    reset();
    requestTimeout?.cancel();
    activeId = null;
    result = {};
    screen = next;
    confirmation = '';
    if (next == _Screen.settings) return;
    assisting = false;
    guestMode = 'full';
    guestShare = guestReceive = false;
    if (onList) {
      address.clear();
      chosen = pairedUrl;
      if (refresh && !scanning) {
        scan();
      } else {
        checkRows();
      }
    }
  }

  void servers() {
    if (temporary || busy || committing) return;
    setState(() {
      navigate(_Screen.servers, refresh: true);
    });
  }

  // The tray's first status identifies the channel. Never store user state in
  // the Flutter bundle or share it between the two installations.
  bool startGuide() {
    final root = widget.localAppData;
    if (root == null || root.isEmpty || bound || history.isNotEmpty)
      return false;
    final product = dev ? 'CloudWorkDev' : 'CloudWork';
    final marker = File.fromUri(
      Directory(root).uri.resolve('$product/data/guide-seen'),
    );
    if (marker.existsSync()) return false;
    guideMarker = marker;
    screen = _Screen.guide;
    return true;
  }

  void finishGuide() {
    if (screen != _Screen.guide) return;
    final marker = guideMarker;
    if (marker == null) {
      setState(() => screen = _Screen.settings);
      return;
    }
    try {
      marker.createSync(recursive: true);
    } on FileSystemException {
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(const SnackBar(content: Text('未能保存引导进度，下次打开时可能再次显示。')));
    }
    setState(() => navigate(_Screen.servers, refresh: true));
  }

  void back() {
    if (screen == _Screen.guide) return finishGuide();
    if (committing || busy) return;
    setState(() {
      if (screen == _Screen.verify && fromManual) {
        editAddress();
      } else if (screen == _Screen.browser) {
        if (beforeBrowser == _Screen.session && idle) {
          navigate(_Screen.servers, refresh: true);
        } else {
          screen = beforeBrowser;
        }
      } else if (screen == _Screen.settings) {
        screen = idle ? _Screen.servers : beforeSettings;
        checkRows();
        reset();
      } else if (onList && currentSession) {
        navigate(_Screen.session);
      } else {
        navigate(_Screen.servers);
      }
    });
  }

  void request(String action, String url) {
    if (committing || busy || temporary) return;
    setState(() {
      submitted = null;
      final probe = action == 'probe';
      if (probe) {
        if (screen == _Screen.servers) fromManual = false;
        navigate(_Screen.verify);
        target = url;
        rowRequests.removeWhere((_, value) => value == url);
      }
      operation = action;
      activeId = ++serial;
      final id = activeId;
      requestTimeout?.cancel();
      requestTimeout = Timer(const Duration(seconds: 12), () {
        if (!mounted || id != activeId || screen != _Screen.verify) return;
        setState(() {
          activeId = null;
          result = {
            'state': 'timeout',
            'text': probe ? '请检查网络后重试。' : '请在首页确认是否已保存。',
          };
        });
      });
      send(action, {
        'url': url,
        'requestId': activeId,
        if (!probe) 'ticket': result['ticket'],
      });
    });
  }

  void probeReply(Message m) {
    final id = m['requestId'];
    if (id is! int) return;
    final state = m['state'] as String? ?? 'invalid';
    final row = rowRequests.remove(id);
    if (row != null) {
      if (m['type'] == 'probeResult') rowStates[row] = state;
      checkRows();
      return;
    }
    if (id != activeId || screen != _Screen.verify) return;
    requestTimeout?.cancel();
    activeId = null;
    final url = m['url'] as String? ?? '';
    final saved = m['type'] == 'serverSaved';
    if ((saved && operation != 'saveServer') ||
        (operation != 'probe' && url.isNotEmpty && url != target)) {
      result = {'state': 'invalid', 'text': '服务器地址已变化，请重新检查。'};
      return;
    }
    result = m;
    if (url.isEmpty) {
      result = {'state': 'invalid', 'text': m['text'] ?? '请输入有效的服务器地址。'};
      return;
    }
    rowRequests.removeWhere((_, value) => value == url);
    rowStates[target] = rowStates[url] = state;
    target = url;
    final trusted = operation == 'trustServer' && state == 'ready';
    if ((saved || trusted) && url != pairedUrl) {
      history[url] = m['name'] as String? ?? history[url] ?? '';
    }
    if (saved || (trusted && idle)) {
      navigate(_Screen.servers);
      confirmation = state == 'offline' ? '地址已保存' : '服务器已保存';
    } else if (state == 'ready' && known(url)) {
      if (currentSession && url == pairedUrl) {
        navigate(_Screen.session);
      } else if (idle) {
        authorize();
      }
    }
  }

  void authorize() {
    chosen = target;
    navigate(_Screen.authorize);
  }

  Future<void> accessPrompt(Message m) async {
    final id = m['requestId'] as String;
    if (pendingRequest != null) return;
    pendingRequest = id;
    final answer = await showDialog<bool>(
      context: context,
      barrierDismissible: false,
      builder: (ctx) {
        promptContext = ctx;
        return AlertDialog(
          title: Text('申请：${m["label"]}'),
          scrollable: true,
          content: Text('${m["host"]}\n\n用途：${m["reason"]}'),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(ctx, false),
              child: const Text('拒绝'),
            ),
            FilledButton(
              onPressed: () => Navigator.pop(ctx, true),
              child: const Text('允许'),
            ),
          ],
        );
      },
    );
    promptContext = null;
    if (mounted && id == pendingRequest) {
      pendingRequest = null;
      send('accessDecision', {'requestId': id, 'allow': answer == true});
    }
  }

  Future<dynamic> receive(dynamic data) async {
    if (!mounted) return null;
    final m = Message.from(data);
    if (m['type'] == 'pulse') return null;
    if (portable && m['type'] == 'accessPrompt') {
      unawaited(accessPrompt(m));
      return null;
    }
    if (m['type'] == 'dismissAccess' && m['requestId'] == pendingRequest) {
      pendingRequest = null;
      final ctx = promptContext;
      if (ctx != null && ctx.mounted && ModalRoute.of(ctx)?.isCurrent == true) {
        Navigator.pop(ctx, false);
      }
      return null;
    }
    if (m['type'] == 'notice') {
      ScaffoldMessenger.of(context)
        ..clearSnackBars()
        ..showSnackBar(SnackBar(content: Text(m['text'])));
      return null;
    }
    setState(() {
      switch (m['type']) {
        case 'window':
          maximized = m['maximized'] == true;
        case 'visibility':
          final wasVisible = visible;
          visible = m['visible'] == true;
          if (!visible) {
            password.clear();
            hiddenDuringAttempt = true;
          }
          if (visible && !wasVisible && onList) scan();
        case 'usbMaintenance':
          usbIssue = m['issue'] as String? ?? '';
          usbMaintaining = m['busy'] == true;
        case 'status':
          receiverFailed = m['receiverFailed'] == true;
          shareReady = m['usbExportReady'] as bool?;
          receiveReady = m['usbReady'] as bool?;
          final previous = temporary;
          final first = mode == 'starting';
          final wasIdle = idle;
          mode = m['state'];
          temporary = m['temporary'] == true || approving;
          // The tray may have connected an extension before this panel was opened.
          if (!temporary && (first || previous)) browserAction('status');
          pin = approving ? m['pin'] as String? ?? '' : '';
          expiresAt = temporary ? m['expiresAt'] as int? ?? 0 : 0;
          master = m['master'] != false;
          ssh = m['ssh'] != false;
          final preview = m['preview'];
          previewReady =
              mode == 'online' &&
              master &&
              ssh &&
              preview?['supported'] == true;
          viewers = previewReady ? preview['viewers'] as int? ?? 0 : 0;
          foreground = m['foreground'] == true;
          version = m['version'] as String? ?? '';
          dev = m['dev'] == true;
          devBuild = m['devBuild'] as String? ?? '';
          allowAccessRequests = m['allowAccessRequests'] != false;
          silentUpdate = m['silentUpdate'] == true;
          cua = m['cua'] != false;
          usb = m['usb'] == true;
          usbReceive = m['usbReceive'] == true;
          usbCleanupIssues = m['usbCleanupIssues'] as int? ?? 0;
          bound = !temporary && m['bound'] == true;
          pairedUrl = bound ? m['host'] : '';
          history = {
            for (final item in (m['history'] ?? []))
              item['url'] as String: item['name'] as String,
          };
          serverName = m['serverName'] ?? '';
          busy = false;
          if (live || temporary) submitted = null;
          if ((temporary &&
                  screen != _Screen.settings &&
                  screen != _Screen.guide) ||
              ((wasIdle || first) && !idle) ||
              (screen == _Screen.session && live)) {
            if (temporary || live || chosen.isEmpty) chosen = m['host'] ?? '';
            if (screen != _Screen.session) navigate(_Screen.session);
          } else if (idle && (previous || screen == _Screen.session || first)) {
            if (!first || !startGuide())
              navigate(_Screen.servers, refresh: true);
          } else if (onList) {
            chosen = pairedUrl;
            checkRows();
          }
          if (m['cleanupNotice'] != true && screen == _Screen.session) reset();
        case 'browser':
          if (browser['target'] != m['target'] &&
              browsers.containsKey(m['target'])) {
            preferredBrowser = m['target'];
          }
          browser = m;
        case 'info':
          machine = m['machine'];
          portable = m['portable'] == true;
          usbAvailable = m['usbAvailable'] != false;
          login = m['login'] == true;
          canUpdate = m['canUpdate'] != false;
        case 'pick':
          servers();
        case 'hidden':
          submitted = null;
          hiddenDuringAttempt = true;
          password.clear();
          final guiding = screen == _Screen.guide && guideMarker != null;
          if (!committing && !temporary && !guiding) {
            navigate(currentSession ? _Screen.session : _Screen.servers);
          }
          Navigator.of(context).popUntil((r) => r.isFirst);
        case 'servers':
          scanTimeout?.cancel();
          scanning = false;
          nearbyNames = Map<String, String>.from(m['names'] ?? {});
          failed = m['failed'] == true;
          urls = List<String>.from(m['urls']).toSet().toList();
          checkRows();
        case 'probeResult':
        case 'serverSaved':
          probeReply(m);
        case 'forgot':
          navigate(_Screen.servers);
        case 'error':
          busy = false;
          if (visible &&
              !hiddenDuringAttempt &&
              idle &&
              onList &&
              submitted != null &&
              m['retryUrl'] == submitted &&
              known(submitted!)) {
            target = submitted!;
            authorize();
          }
          submitted = null;
          error = m['text'];
      }
    });
    return null;
  }

  Future<void> removeServer(String url, {required bool paired}) async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(paired ? '断开并移除配对？' : '删除已保存的地址？'),
        content: Text(url),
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
    if (paired ? pairedUrl != url : pairedUrl == url) return;
    setState(() {
      busy = true;
      rowStates.remove(url);
    });
    send(paired ? 'removePair' : 'removeHistory', {'url': url});
  }

  void switchMode(bool next) {
    if (!idle || busy || next == assisting) return;
    setState(() {
      password.clear();
      reset();
      assisting = next;
      guestMode = 'full';
      guestShare = guestReceive = false;
    });
  }

  Future<void> connect() async {
    if (!idle || busy || restricted || screen != _Screen.authorize) return;
    if (!assisting && !paired && password.text.length > 1024) {
      setState(() => error = '设备接入密码过长');
      return;
    }
    if (!assisting && !paired && password.text.trim().isEmpty) {
      setState(() => error = '请输入设备接入密码');
      return;
    }
    if (replacing) {
      final old = pairedUrl, next = chosen;
      final ok = await showDialog<bool>(
        context: context,
        builder: (ctx) => AlertDialog(
          title: const Text('切换长期绑定？'),
          scrollable: true,
          content: Text('当前：$old\n切换到：$next'),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(ctx),
              child: const Text('取消'),
            ),
            FilledButton(
              onPressed: () => Navigator.pop(ctx, true),
              child: const Text('确认切换'),
            ),
          ],
        ),
      );
      if (!mounted ||
          ok != true ||
          !replacing ||
          old != pairedUrl ||
          next != chosen ||
          !idle ||
          busy ||
          restricted ||
          !visible ||
          screen != _Screen.authorize ||
          password.text.trim().isEmpty)
        return;
    }
    setState(() {
      busy = true;
      error = '';
    });
    submitted = !assisting && !paired ? chosen : null;
    hiddenDuringAttempt = false;
    send('connect', {
      'url': chosen,
      if (assisting) ...{
        'temporary': true,
        'mode': guestMode,
        'usb': guestShare,
        'usbReceive': guestReceive,
      },
      if (replacing) 'replaceUrl': pairedUrl,
      if (!assisting && !paired) 'password': password.text,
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

  String stateLabel(String? state) => switch (state) {
    'ready' => '可用',
    'untrusted' => '待核对',
    'changed' => '身份变化',
    'offline' => '离线',
    'expired' => '证书过期',
    'invalid' => '检查失败',
    'incompatible' => '不兼容',
    _ => '检查中',
  };

  Color get success => colors.brightness == Brightness.dark
      ? const Color(0xff6dd7ab)
      : const Color(0xff087751);
  Widget endpoint(String url) {
    final isPair = pairedUrl == url;
    final session = isPair && currentSession;
    final state = rowStates[url];
    final name = isPair ? serverName : history[url] ?? nearbyNames[url] ?? '';
    final uri = Uri.tryParse(url);
    final warning = state == 'changed' || state == 'expired';
    final positive =
        session && live && mode != 'paused' || !session && state == 'ready';
    final tone = positive
        ? success
        : warning
        ? colors.error
        : state == 'untrusted'
        ? link
        : muted;
    return Tooltip(
      message: url,
      child: ListTile(
        contentPadding: const EdgeInsets.only(left: 12, right: 5),
        horizontalTitleGap: 11,
        minLeadingWidth: 28,
        leading: Container(
          width: 33,
          height: 33,
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: (isPair ? link : muted).withValues(alpha: .105),
            borderRadius: BorderRadius.circular(9),
          ),
          child: Icon(
            isPair ? Icons.link_rounded : Icons.dns_outlined,
            color: isPair ? link : muted,
            size: 18,
          ),
        ),
        onTap: busy
            ? null
            : session
            ? () => setState(() => navigate(_Screen.session))
            : () {
                fromManual = false;
                request('probe', url);
              },
        title: Text(
          name.isEmpty ? uri?.host ?? url : name,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600),
        ),
        subtitle: Text(
          uri?.authority ?? url,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: TextStyle(color: muted, fontSize: 14),
        ),
        trailing: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(Icons.circle, size: 7, color: tone),
            const SizedBox(width: 5),
            Text(
              session ? label : stateLabel(state),
              style: TextStyle(fontSize: 14, color: tone),
            ),
            if (known(url))
              IconButton(
                tooltip: isPair ? '移除' : '删除',
                onPressed: busy
                    ? null
                    : () => removeServer(url, paired: isPair),
                icon: symbol(Icons.delete_outline),
              )
            else
              const Padding(
                padding: EdgeInsets.symmetric(horizontal: 10),
                child: Icon(Icons.chevron_right_rounded, size: 18),
              ),
          ],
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
        fontSize: 14,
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

  Widget titleBar({bool showBack = false}) => header(
    leading: showBack ? backButton() : null,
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
          message: '$machine  ·  v$version${dev ? " · $devBuild" : ""}',
          child: Text(
            dev ? 'CloudWork Dev' : 'CloudWork',
            style: const TextStyle(
              fontSize: 14,
              fontWeight: FontWeight.w600,
              letterSpacing: -.4,
            ),
          ),
        ),
      ],
    ),
    action: IconButton(
      tooltip: '设置',
      onPressed: busy
          ? null
          : () => setState(() {
              beforeSettings = screen;
              navigate(_Screen.settings);
            }),
      icon: symbol(Icons.settings_outlined),
    ),
  );

  Widget backButton() => IconButton(
    tooltip: '返回',
    icon: symbol(Icons.arrow_back_rounded),
    onPressed: committing || busy ? null : back,
  );

  Widget pageBar(String title, {Widget? action}) => header(
    leading: backButton(),
    title: Text(title, style: const TextStyle(fontWeight: FontWeight.w600)),
    action: action ?? const SizedBox.shrink(),
  );

  static const browsers = {
    'chrome': 'Google Chrome',
    'edge': 'Microsoft Edge',
    'chromium': 'Chromium',
    'brave': 'Brave',
  };
  void browserAction(String op, [Message args = const {}]) =>
      send('browser', {'op': op, ...args});

  bool get showBrowser => !guest && browser.isNotEmpty;
  bool get browserEnabled => browser['enabled'] == true;
  bool get browserConfigured => browsers.containsKey(browser['target']);
  bool get browserConnected => (browser['profiles'] as List? ?? const []).any(
    (p) => p['id'] == browser['selected'],
  );

  String get browserSummary {
    if (!browserConfigured) return '配置扩展';
    final name = switch (browser['target']) {
      'chrome' => 'Chrome',
      'edge' => 'Edge',
      _ => browsers[browser['target']]!,
    };
    if ((browser['error'] ?? '').isNotEmpty) return '$name · 查看问题';
    if (!browserConnected) return '$name · 等待连接';
    if (browserEnabled && mode == 'paused') return '$name · 已暂停';
    return '$name · 已连接';
  }

  void openBrowser() {
    setState(() {
      beforeBrowser = screen;
      if (browserConfigured) preferredBrowser = browser['target'];
      screen = _Screen.browser;
    });
    browserAction('status');
  }

  void toggleBrowser(bool value) {
    if (value && !browserConfigured) {
      openBrowser();
      return;
    }
    browserAction('enable', {'value': value});
  }

  Widget browserLink({bool settings = false}) => Row(
    mainAxisSize: MainAxisSize.min,
    children: [
      Flexible(
        child: Text(
          settings && !browserConfigured ? '浏览器扩展' : browserSummary,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: TextStyle(fontSize: 14, color: link),
        ),
      ),
      Icon(Icons.chevron_right_rounded, size: 16, color: link),
    ],
  );

  Widget browserSettings() {
    final target = browser['target'] ?? '';
    final configured = browserConfigured;
    final linked = browser['ready'] == true;
    final profiles = (browser['profiles'] as List?) ?? [];
    final selected = browser['selected'] ?? '';
    final connected = browserConnected;
    final same = target == preferredBrowser;
    final String problem = browser['error'] ?? '';
    Widget location(String title, String value, String op) => ListTile(
      title: Text(title),
      subtitle: SelectableText(value, style: const TextStyle(fontSize: 14)),
      onTap: () => browserAction(op),
      trailing: IconButton(
        tooltip: '复制$title',
        icon: symbol(Icons.copy_outlined),
        onPressed: () async {
          await Clipboard.setData(ClipboardData(text: value));
          if (mounted)
            ScaffoldMessenger.of(
              context,
            ).showSnackBar(SnackBar(content: Text('已复制$title')));
        },
      ),
    );
    return panel(pageBar('浏览器扩展'), [
      Expanded(
        child: ListView(
          padding: const EdgeInsets.fromLTRB(22, 2, 22, 20),
          children: [
            noteLabel('目标浏览器'),
            card([
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 6, 16, 8),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    DropdownButtonHideUnderline(
                      child: DropdownButton<String>(
                        isExpanded: true,
                        value: preferredBrowser,
                        items: [
                          for (final b in browsers.entries)
                            DropdownMenuItem(
                              value: b.key,
                              child: Text(b.value),
                            ),
                        ],
                        onChanged: (v) {
                          if (v != null) setState(() => preferredBrowser = v);
                        },
                      ),
                    ),
                    if (!same) ...[
                      if (configured)
                        Text('切换后将断开原浏览器', style: TextStyle(color: muted)),
                      const SizedBox(height: 10),
                      FilledButton(
                        onPressed: () => browserAction('install', {
                          'target': preferredBrowser,
                        }),
                        child: Text(configured ? '切换并准备扩展' : '准备安装'),
                      ),
                    ],
                  ],
                ),
              ),
            ]),
            if (problem.isNotEmpty)
              Padding(
                padding: const EdgeInsets.all(8),
                child: Text(problem, style: TextStyle(color: colors.error)),
              ),
            if (configured) ...[
              noteLabel(
                '${browsers[target]} · ${connected ? '扩展已连接' : '等待扩展连接'}',
              ),
              card([
                SwitchListTile(
                  title: const Text('允许 Agent 操作浏览器'),
                  subtitle: linked && mode != 'online'
                      ? const Text('等待设备连接')
                      : null,
                  value: browserEnabled,
                  onChanged: toggleBrowser,
                ),
                if (profiles.isNotEmpty) ...[
                  rule(),
                  for (final p in profiles)
                    ListTile(
                      title: Text(p['name']),
                      trailing: Icon(
                        p['id'] == selected
                            ? Icons.check_circle
                            : Icons.circle_outlined,
                        color: p['id'] == selected ? colors.primary : muted,
                      ),
                      onTap: () => browserAction('profile', {'id': p['id']}),
                    ),
                ],
              ]),
              noteLabel('安装步骤'),
              card([
                location('① 打开扩展页', browser['help'], 'open'),
                rule(),
                const ListTile(
                  title: Text('② 开启开发者模式'),
                  subtitle: const Text('选择「加载已解压的扩展程序」，粘贴下方路径。'),
                ),
                rule(),
                location('③ 打开扩展目录', browser['path'], 'reveal'),
              ]),
              Padding(
                padding: const EdgeInsets.fromLTRB(6, 12, 6, 6),
                child: Text(
                  '点击扩展图标共享当前网页，再点一次撤回。',
                  style: TextStyle(color: muted, fontSize: 14),
                ),
              ),
              Wrap(
                alignment: WrapAlignment.spaceBetween,
                children: [
                  if (same)
                    TextButton(
                      onPressed: () =>
                          browserAction('install', {'target': target}),
                      child: const Text('重新准备并关闭授权'),
                    ),
                  TextButton(
                    onPressed: () => browserAction('remove'),
                    child: Text(
                      '移除本机连接',
                      style: TextStyle(color: colors.error),
                    ),
                  ),
                ],
              ),
            ],
          ],
        ),
      ),
    ]);
  }

  Widget guide() {
    final pages = [
      (
        from: Icons.laptop_mac_rounded,
        to: Icons.cloud_outlined,
        title: '添加服务器',
        text: '在首页选择附近的服务器。找不到时，点「手动添加」，输入管理员提供的 IP 或主机名。',
        tip: '设备端口默认为 7576。要指定其他端口，请输入「主机名:端口」。',
      ),
      (
        from: Icons.fingerprint_rounded,
        to: Icons.verified_user_outlined,
        title: '核对服务器身份',
        text: '若出现核对码，请与管理页「服务器设置」中的核对码逐组比对。完全一致才点「核对并信任」。',
        tip: '服务器保存后，在首页点选它，进入「授权与连接」。',
      ),
      (
        from: Icons.link_rounded,
        to: dev ? Icons.key_rounded : Icons.support_agent_rounded,
        title: dev ? '绑定开发版' : '选择连接方式',
        text: dev
            ? '输入管理员提供的设备接入密码，再点「连接并绑定」。以后重连无需再输。'
            : '自己的电脑选「长期绑定」，输入管理员提供的设备接入密码。以后重连无需再输。',
        tip: dev ? 'Dev 只支持长期绑定，和普通版分开配对。' : '请人帮忙时，选「临时协助」。生成的协助码只私下发给你信任的人。',
      ),
      (
        from: Icons.desktop_windows_outlined,
        to: Icons.pause_circle_outline_rounded,
        title: '控制与暂停',
        text: '「仅终端」也允许对方以你的身份执行命令。需要操作桌面时再选「后台控制」或「完整控制」。',
        tip: '要暂时停止远程操作，请点「暂停控制」。收起到托盘不会暂停。',
      ),
    ];
    final step = guideStep;
    final page = pages[step];
    final last = step == pages.length - 1;
    final replay = guideMarker == null;
    return panel(
      header(
        title: Text(
          dev ? 'Dev 新手引导' : '新手引导',
          style: const TextStyle(fontWeight: FontWeight.w600),
        ),
        action: TextButton(
          style: TextButton.styleFrom(foregroundColor: link),
          onPressed: finishGuide,
          child: Text(replay ? '关闭' : '跳过'),
        ),
      ),
      [
        Padding(
          padding: const EdgeInsets.fromLTRB(22, 2, 22, 14),
          child: Row(
            children: [
              for (var i = 0; i < pages.length; i++)
                Expanded(
                  child: AnimatedContainer(
                    duration: motion(context, 180),
                    height: 4,
                    margin: const EdgeInsets.only(right: 7),
                    decoration: BoxDecoration(
                      color: i <= step ? link : colors.outlineVariant,
                      borderRadius: BorderRadius.circular(2),
                    ),
                  ),
                ),
              Text(
                '${step + 1} / ${pages.length}',
                style: TextStyle(color: muted, fontSize: 12),
              ),
            ],
          ),
        ),
        Expanded(
          child: SingleChildScrollView(
            key: ValueKey(step),
            padding: const EdgeInsets.symmetric(horizontal: 22),
            child: _Rise(
              index: 0,
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Container(
                    height: (MediaQuery.sizeOf(context).height - 358).clamp(
                      76.0,
                      126.0,
                    ),
                    decoration: BoxDecoration(
                      borderRadius: BorderRadius.circular(16),
                      gradient: LinearGradient(
                        colors: [
                          link.withValues(alpha: .14),
                          const Color(0xff21b8ab).withValues(alpha: .12),
                        ],
                      ),
                    ),
                    child: Row(
                      mainAxisAlignment: MainAxisAlignment.center,
                      children: [
                        Icon(page.from, color: link, size: 37),
                        for (var i = 0; i < 5; i++)
                          Padding(
                            padding: const EdgeInsets.symmetric(horizontal: 6),
                            child: Icon(
                              Icons.circle,
                              size: 4,
                              color: link.withValues(alpha: .28 + .14 * i),
                            ),
                          ),
                        CircleAvatar(
                          radius: 25,
                          backgroundColor: accent,
                          child: Icon(page.to, color: Colors.white, size: 28),
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(height: 14),
                  Semantics(
                    header: true,
                    liveRegion: true,
                    child: Text(
                      page.title,
                      style: const TextStyle(
                        fontSize: 21,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ),
                  const SizedBox(height: 6),
                  Text(
                    page.text,
                    style: TextStyle(fontSize: 14, height: 1.55, color: muted),
                  ),
                  const SizedBox(height: 12),
                  hintCard(page.tip, icon: Icons.lightbulb_outline_rounded),
                ],
              ),
            ),
          ),
        ),
        formActions(
          Row(
            children: [
              if (step != 0) ...[
                OutlinedButton(
                  style: OutlinedButton.styleFrom(foregroundColor: link),
                  onPressed: () => setState(() => guideStep = step - 1),
                  child: const Text('上一步'),
                ),
                const SizedBox(width: 12),
              ],
              Expanded(
                child: FilledButton(
                  onPressed: last
                      ? finishGuide
                      : () => setState(() => guideStep = step + 1),
                  child: Text(last ? (replay ? '返回设置' : '完成') : '下一步'),
                ),
              ),
            ],
          ),
        ),
      ],
    );
  }

  Widget settingsBar() => pageBar(
    '设置',
    action: widget.localAppData == null
        ? null
        : TextButton.icon(
            style: TextButton.styleFrom(foregroundColor: link),
            onPressed: () => setState(() {
              guideMarker = null;
              guideStep = 0;
              screen = _Screen.guide;
            }),
            icon: const Icon(Icons.explore_outlined, size: 17),
            label: const Text('新手引导'),
          ),
  );

  Widget settings() => panel(settingsBar(), [
    Expanded(
      child: ListView(
        padding: const EdgeInsets.symmetric(horizontal: 22),
        children: [
          if (dev) ...[
            noteLabel('开发通道'),
            card([ListTile(title: Text('v$version · $devBuild'))]),
          ] else ...[
            noteLabel('应用更新'),
            card([
              if (canUpdate) ...[
                SwitchListTile(
                  title: const Text('自动静默更新'),
                  value: silentUpdate,
                  onChanged: (value) => send('silentUpdate', {'value': value}),
                ),
                rule(),
              ],
              ListTile(
                title: const Text('检查更新'),
                trailing: Text('v$version'),
                onTap: () => send('update'),
              ),
            ]),
          ],
          if (portable) ...[
            noteLabel('系统集成'),
            card([
              SwitchListTile(
                title: const Text('登录时启动'),
                value: login,
                onChanged: (value) => send('login', {'value': value}),
              ),
              rule(),
              ListTile(
                title: const Text('退出 CloudWork'),
                onTap: () => send('quit'),
              ),
            ]),
          ],
          if (!temporary) ...[
            noteLabel('独立控制'),
            card([
              ListTile(
                title: const Text('操作浏览器'),
                subtitle: browserLink(settings: true),
                onTap: openBrowser,
                trailing: Switch(
                  value: browserEnabled,
                  onChanged: toggleBrowser,
                ),
              ),
            ]),
          ],
          card([
            SwitchListTile(
              title: const Text('允许 AI 申请更多权限'),
              value: allowAccessRequests,
              onChanged: (value) =>
                  send('allowAccessRequests', {'value': value}),
            ),
          ]),
          noteLabel('诊断'),
          card([
            ListTile(title: const Text('桌面自检'), onTap: () => send('check')),
            if (showUsb) ...[
              rule(),
              ListTile(
                title: const Text('检查 USB 组件'),
                onTap: () => send('checkUsb'),
              ),
            ],
          ]),
          if (error.isNotEmpty) note(''),
        ],
      ),
    ),
  ]);

  Widget credentials() => Padding(
    padding: const EdgeInsets.only(bottom: 5),
    child: TextField(
      controller: password,
      autofocus: true,
      style: const TextStyle(fontSize: 14),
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
        title: const Text('启用远程访问和 SSH？'),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(c),
            child: const Text('保留限制'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(c, true),
            child: const Text('启用'),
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
    final repair = !portable && !temporary && !draft && showUsb;
    Widget retry(String hint, String action) => IconButton(
      tooltip: hint,
      icon: const Icon(Icons.refresh_rounded, size: 19),
      color: link,
      onPressed: usbMaintaining || busy ? null : () => send(action),
    );
    const section = TextStyle(
      fontWeight: FontWeight.w600,
      fontSize: 14,
      height: 20 / 14,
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
        if (!idle && !tight) const SizedBox(height: 12),
        if (previewReady) ...[
          SizedBox(height: tight ? 0 : 6),
          Text(
            viewers > 0 ? '屏幕共享中 · $viewers 人观看' : '屏幕预览就绪',
            style: TextStyle(
              color: viewers > 0 ? colors.error : muted,
              fontSize: 14,
            ),
          ),
        ],
        if (usbCleanupIssues > 0)
          Padding(
            padding: const EdgeInsets.only(top: 8),
            child: Text(
              'USB 归还未确认 · $usbCleanupIssues 项',
              style: TextStyle(color: colors.error, fontSize: 14),
            ),
          ),
        if (showBrowser) ...[
          SizedBox(height: idle || tight ? 2 : 10),
          _Port(
            title: '操作浏览器',
            icon: Icons.language_rounded,
            value: browserEnabled,
            accent: accent,
            change: locked && !browserEnabled
                ? null
                : () => toggleBrowser(!browserEnabled),
            detail: InkWell(
              key: const ValueKey('browserSettingsLink'),
              onTap: openBrowser,
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 8),
                child: browserLink(),
              ),
            ),
          ),
        ],
        if (showUsb) ...[
          SizedBox(
            height: idle || tight
                ? 6
                : showBrowser || previewReady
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
                          '检查 USB 组件 ›',
                          style: TextStyle(color: link, fontSize: 14),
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
            detail: repair && usbIssue.isNotEmpty
                ? retry('$usbIssue · 重新安装 USB 组件', 'retryUsb')
                : null,
            change: locked ? null : () => change('usb', !share),
          ),
          rule(),
          _Port(
            title: '接收远端 USB 设备',
            icon: Icons.south_west_rounded,
            value: receive,
            accent: accent,
            detail: repair && usbIssue.isEmpty &&
                    (receiverFailed || (live && receive && receiveReady == false))
                ? retry('重新安装 USB 接收主控', 'retryReceiver')
                : null,
            change: locked ? null : () => change('usbReceive', !receive),
          ),
        ],
      ],
    );
  }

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
        : replacing
        ? '切换并绑定'
        : paired
        ? '连接'
        : '连接并绑定';
    final notice = error.isNotEmpty ? error : null;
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
                  style: TextStyle(fontSize: 14, color: colors.error),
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
                      textStyle: const TextStyle(fontSize: 14),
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
                      message: temporary || portable
                          ? '断开后不会自动重连'
                          : '断开后将取消登录自启',
                      child: OutlinedButton(
                        style: OutlinedButton.styleFrom(
                          side: BorderSide(color: colors.outlineVariant),
                          shape: RoundedRectangleBorder(
                            borderRadius: BorderRadius.circular(9),
                          ),
                          foregroundColor: colors.onSurface,
                          minimumSize: const Size(0, 36),
                          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                          textStyle: const TextStyle(fontSize: 14),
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
                      style: TextStyle(color: muted, fontSize: 14, height: 1.4),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 10),
              Icon(
                Icons.circle,
                size: 7,
                color: idle || live && !paused ? accent : muted,
              ),
              const SizedBox(width: 6),
              AnimatedSwitcher(
                duration: motion(context, 160),
                child: Text(
                  idle ? '可用' : label,
                  key: ValueKey(idle ? 'verified' : label),
                  style: TextStyle(
                    fontSize: 14,
                    color: idle || live && !paused ? link : muted,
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

  Widget connection() => panel(idle ? pageBar('授权与连接') : titleBar(), [
    Expanded(
      child: ListView(
        padding: const EdgeInsets.symmetric(horizontal: 22),
        children: [
          if (idle && !dev)
            Padding(
              padding: const EdgeInsets.only(bottom: 1),
              child: _Tabs(
                names: const ['长期绑定', '临时协助'],
                icons: const [Icons.link_rounded, Icons.support_agent_rounded],
                selected: draft ? 1 : 0,
                onSelect: busy ? null : (i) => switchMode(i == 1),
                color: accent,
              ),
            ),
          summary(),
          if (idle && !assisting && !paired) credentials(),
          if (temporary && expiresAt > 0)
            _Countdown(
              pin: pin,
              until: expiresAt,
              approval: approving,
              visible: visible,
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
                "等待对方输入协助码…",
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
            if (idle && replacing && !restricted)
              hintCard('沿用当前控制设置', icon: Icons.verified_user_outlined)
            else
              controls(),
          ],
        ],
      ),
    ),
    actions(),
  ]);

  Widget picker() {
    final nearby = urls.where((url) => !known(url)).toList();
    final fresh = !bound && history.isEmpty;
    final empty = nearby.isEmpty && fresh;
    void add() {
      setState(() {
        fromManual = true;
        address.clear();
        navigate(_Screen.manual);
      });
    }

    final addButton = FilledButton.icon(
      onPressed: busy ? null : add,
      icon: const Icon(Icons.add, size: 17),
      label: const Text('手动添加'),
    );
    Widget group(Iterable<String> list) => card([
      for (final (i, url) in list.indexed) ...[
        if (i > 0) rule(),
        endpoint(url),
      ],
    ]);
    return panel(titleBar(showBack: currentSession), [
      Padding(
        padding: const EdgeInsets.fromLTRB(22, 5, 22, 6),
        child: Row(
          children: [
            const Expanded(
              child: Text(
                '服务器',
                style: TextStyle(fontSize: 22, fontWeight: FontWeight.w600),
              ),
            ),
            IconButton(
              tooltip: '刷新',
              onPressed: scanning || busy ? null : () => setState(scan),
              icon: symbol(Icons.refresh_rounded),
            ),
            if (!empty) ...[const SizedBox(width: 6), addButton],
          ],
        ),
      ),
      Expanded(
        child: ListView(
          padding: const EdgeInsets.fromLTRB(22, 0, 22, 20),
          children: [
            if (error.isNotEmpty) hintCard(error, warning: true),
            if (confirmation.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(bottom: 8),
                child: hintCard(
                  confirmation,
                  icon: Icons.check_circle_outline_rounded,
                ),
              ),
            if (bound) ...[
              noteLabel('已配对'),
              card([endpoint(pairedUrl)]),
            ],
            if (history.isNotEmpty) ...[noteLabel('已保存'), group(history.keys)],
            if (!empty) ...[
              noteLabel(scanning ? '正在发现附近的服务器…' : '附近   ${nearby.length}'),
              if (nearby.isNotEmpty)
                group(nearby)
              else if (!scanning)
                Padding(
                  padding: const EdgeInsets.only(left: 6, top: 3),
                  child: Text(
                    failed ? '发现失败，请刷新' : '未发现其他服务器',
                    style: TextStyle(color: muted, fontSize: 14),
                  ),
                ),
            ] else ...[
              const SizedBox(height: 6),
              Container(
                padding: const EdgeInsets.fromLTRB(20, 22, 20, 21),
                decoration: BoxDecoration(
                  borderRadius: BorderRadius.circular(17),
                  border: Border.all(color: colors.outlineVariant),
                  gradient: LinearGradient(
                    begin: Alignment.topLeft,
                    end: Alignment.bottomRight,
                    colors: [
                      link.withValues(alpha: .085),
                      colors.surfaceContainer.withValues(alpha: .3),
                    ],
                  ),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Container(
                      padding: const EdgeInsets.all(10),
                      decoration: BoxDecoration(
                        borderRadius: BorderRadius.circular(12),
                        color: link.withValues(alpha: .11),
                      ),
                      child: Icon(Icons.dns_outlined, color: link, size: 25),
                    ),
                    const SizedBox(height: 17),
                    const Text(
                      '添加第一台服务器',
                      style: TextStyle(
                        fontSize: 18,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    const SizedBox(height: 18),
                    SizedBox(
                      width: double.infinity,
                      height: 39,
                      child: addButton,
                    ),
                  ],
                ),
              ),
              const SizedBox(height: 14),
              Row(
                mainAxisAlignment: MainAxisAlignment.center,
                children: [
                  Icon(Icons.wifi_find_rounded, color: muted, size: 16),
                  const SizedBox(width: 6),
                  Flexible(
                    child: Text(
                      scanning
                          ? '正在发现附近的服务器…'
                          : failed
                          ? '发现失败，请刷新'
                          : '未发现新服务器',
                      style: TextStyle(color: muted, fontSize: 14),
                    ),
                  ),
                ],
              ),
            ],
          ],
        ),
      ),
    ], maxHeight: 720);
  }

  // Address, server identity and authorization are separate commitments.
  Widget stepLine(int step) {
    final labels = ['地址', '验证', '保存'];
    return Padding(
      padding: const EdgeInsets.only(top: 3, bottom: 18),
      child: Row(
        children: [
          for (final (i, label) in labels.indexed) ...[
            if (i > 0)
              Expanded(
                child: Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 10),
                  child: Divider(
                    color: i <= step ? link : colors.outlineVariant,
                  ),
                ),
              ),
            DecoratedBox(
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                color: i == step
                    ? accent
                    : i < step
                    ? link.withValues(alpha: .13)
                    : colors.surfaceContainer,
              ),
              child: SizedBox.square(
                dimension: 21,
                child: Center(
                  child: i < step
                      ? Icon(Icons.check_rounded, color: link, size: 15)
                      : Text(
                          '${i + 1}',
                          style: TextStyle(
                            fontSize: 14,
                            fontWeight: FontWeight.w600,
                            color: i == step ? Colors.white : muted,
                          ),
                        ),
                ),
              ),
            ),
            const SizedBox(width: 6),
            Text(
              label,
              style: TextStyle(
                color: i == step ? colors.onSurface : muted,
                fontSize: 14,
                fontWeight: i == step ? FontWeight.w600 : FontWeight.normal,
              ),
            ),
          ],
        ],
      ),
    );
  }

  Widget hintCard(
    String text, {
    bool warning = false,
    IconData icon = Icons.info_outline_rounded,
  }) {
    final tone = warning ? colors.error : link;
    return Semantics(
      liveRegion: true,
      child: Container(
        decoration: BoxDecoration(
          color: tone.withValues(alpha: warning ? .085 : .065),
          borderRadius: BorderRadius.circular(12),
        ),
        padding: const EdgeInsets.symmetric(horizontal: 13, vertical: 11),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Icon(icon, size: 17, color: tone),
            const SizedBox(width: 9),
            Expanded(
              child: Text(
                text,
                style: TextStyle(
                  fontSize: 14,
                  height: 1.5,
                  color: warning ? tone : colors.onSurface,
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget formActions(Widget primary, [Widget? secondary]) => Padding(
    padding: const EdgeInsets.fromLTRB(22, 12, 22, 18),
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        ConstrainedBox(
          constraints: const BoxConstraints(minHeight: 40),
          child: primary,
        ),
        if (secondary != null) ...[const SizedBox(height: 7), secondary],
      ],
    ),
  );

  void editAddress() {
    final raw = fromManual ? address.text : target;
    navigate(_Screen.manual);
    address.value = TextEditingValue(
      text: raw,
      selection: TextSelection.collapsed(offset: raw.length),
    );
  }

  Widget manual() {
    void check() {
      if (screen != _Screen.manual || activeId != null || busy) return;
      final url = address.text.trim();
      if (url.isEmpty ||
          url.length > 1024 ||
          RegExp(r'[\s@?#]').hasMatch(url)) {
        setState(
          () => error = url.isEmpty ? '请输入 IP 或主机名' : '只填服务器地址，不要包含账号、密码或查询参数。',
        );
        return;
      }
      fromManual = true;
      request('probe', url);
    }

    return panel(pageBar('手动添加'), [
      Expanded(
        child: ListView(
          padding: const EdgeInsets.fromLTRB(22, 10, 22, 0),
          children: [
            stepLine(0),
            const Text(
              '服务器地址',
              style: TextStyle(fontSize: 19, fontWeight: FontWeight.w600),
            ),
            const SizedBox(height: 5),
            Text(
              'IP 或主机名 · 默认端口 7576',
              style: TextStyle(fontSize: 14, color: muted),
            ),
            const SizedBox(height: 15),
            TextField(
              controller: address,
              autofocus: true,
              autocorrect: false,
              enableSuggestions: false,
              textInputAction: TextInputAction.next,
              textDirection: TextDirection.ltr,
              style: const TextStyle(fontSize: 14),
              onSubmitted: (_) => check(),
              onChanged: (_) => setState(reset),
              decoration: InputDecoration(
                hintText: '例如 192.168.1.20 或 office.lan:7576',
                hintStyle: TextStyle(fontSize: 14, color: muted),
                prefixIcon: Icon(Icons.dns_outlined, color: muted, size: 19),
                suffixIcon: address.text.isEmpty
                    ? null
                    : IconButton(
                        tooltip: '清空地址',
                        icon: symbol(Icons.close_rounded),
                        onPressed: () => setState(() {
                          address.clear();
                          reset();
                        }),
                      ),
                filled: true,
                fillColor: colors.surfaceContainer,
                border: OutlineInputBorder(
                  borderRadius: BorderRadius.circular(11),
                  borderSide: BorderSide.none,
                ),
                focusedBorder: OutlineInputBorder(
                  borderRadius: BorderRadius.circular(11),
                  borderSide: BorderSide(color: accent, width: 1.5),
                ),
              ),
            ),
            const SizedBox(height: 14),
            if (error.isNotEmpty) hintCard(error, warning: true),
          ],
        ),
      ),
      formActions(
        FilledButton.icon(
          onPressed: check,
          icon: const Icon(Icons.arrow_forward_rounded, size: 17),
          iconAlignment: IconAlignment.end,
          label: const Text('检查服务器'),
        ),
      ),
    ], maxHeight: 410);
  }

  Widget verification() {
    final state = result['state'] as String?;
    final pending = activeId != null;
    final ticket = (result['ticket'] as String? ?? '').isNotEmpty;
    final code = result['code'] as String? ?? '';
    final untrusted = state == 'untrusted';
    final ready = state == 'ready';
    final changed = state == 'changed';
    final offline = state == 'offline';
    final legacy =
        idle && state == 'incompatible' && bound && target == pairedUrl;
    final knownReady = ready && known(target);
    final needsDisconnect = knownReady && !idle;
    final adding = !known(target);
    final bad =
        changed ||
        state == 'expired' ||
        state == 'incompatible' ||
        state == 'invalid' ||
        state == 'timeout';
    final tone = pending || untrusted
        ? link
        : bad
        ? colors.error
        : offline
        ? muted
        : success;
    final uri = Uri.tryParse(target);
    final host = uri != null && uri.hasAuthority ? uri.authority : target;
    final server = (result['name'] as String? ?? '').trim();
    final icon = untrusted
        ? Icons.fingerprint_rounded
        : ready
        ? Icons.verified_rounded
        : offline
        ? Icons.cloud_off_rounded
        : changed
        ? Icons.gpp_bad_outlined
        : Icons.error_outline_rounded;
    final title = pending
        ? (committing ? '正在保存…' : '正在检查服务器…')
        : state == 'timeout'
        ? '未收到响应'
        : untrusted
        ? '核对服务器身份'
        : changed
        ? '服务器身份已变化'
        : ready
        ? '服务器可用'
        : offline
        ? '服务器暂时离线'
        : state == 'expired'
        ? '证书不在有效期内'
        : state == 'incompatible'
        ? '未识别到设备服务'
        : '无法完成检查';
    void retry() {
      request('probe', target);
    }

    void edit() => setState(editAddress);
    Widget? secondary;
    Widget primary;
    if (pending) {
      primary = OutlinedButton(
        onPressed: committing ? null : back,
        child: Text(committing ? '保存' : '取消检查'),
      );
    } else if (untrusted) {
      final valid = RegExp(r'^[A-F0-9]{4}( [A-F0-9]{4}){5}$').hasMatch(code);
      primary = FilledButton(
        onPressed: ticket && valid
            ? () => request('trustServer', target)
            : null,
        child: const Text('核对并信任'),
      );
      secondary = TextButton(onPressed: back, child: const Text('取消'));
    } else if (needsDisconnect) {
      primary = FilledButton(
        onPressed: busy
            ? null
            : () {
                setState(() => busy = true);
                send('disconnect');
              },
        child: const Text('断开当前连接'),
      );
      secondary = TextButton(
        onPressed: () => setState(() => navigate(_Screen.servers)),
        child: const Text('保留连接，返回首页'),
      );
    } else if (knownReady || legacy) {
      primary = FilledButton(
        onPressed: () => setState(authorize),
        child: const Text('前往授权'),
      );
    } else if (ready && ticket) {
      primary = FilledButton.icon(
        onPressed: () => request('saveServer', target),
        icon: const Icon(Icons.add_rounded, size: 18),
        label: const Text('保存到首页'),
      );
      secondary = TextButton(onPressed: edit, child: const Text('修改地址'));
    } else {
      primary = FilledButton.icon(
        onPressed: state == 'invalid' ? edit : retry,
        icon: Icon(
          state == 'invalid' ? Icons.edit_outlined : Icons.refresh_rounded,
          size: 18,
        ),
        label: Text(state == 'invalid' ? '修改地址' : '重新检查'),
      );
      if (state != 'invalid')
        secondary = Row(
          children: [
            Expanded(
              child: TextButton(onPressed: edit, child: const Text('修改地址')),
            ),
            if (ticket && adding && offline)
              Expanded(
                child: OutlinedButton(
                  onPressed: () => request('saveServer', target),
                  child: const Text('仅保存地址'),
                ),
              ),
          ],
        );
    }
    final message = changed
        ? '请与管理员核实后再添加。'
        : knownReady && !needsDisconnect && bound && target != pairedUrl
        ? '新配对成功后将替换原配对。'
        : legacy
        ? '旧版服务器不支持检查。'
        : ready
        ? ''
        : offline && adding
        ? result['text'] as String? ?? '检查网络或服务器状态'
        : result['text'] as String? ?? '请检查地址或稍后重试。';
    return panel(pageBar(adding ? '添加服务器' : '服务器检查'), [
      Expanded(
        child: ListView(
          padding: const EdgeInsets.fromLTRB(22, 7, 22, 0),
          children: [
            if (adding) stepLine(ready || operation == 'saveServer' ? 2 : 1),
            Row(
              children: [
                Container(
                  width: 39,
                  height: 39,
                  decoration: BoxDecoration(
                    color: tone.withValues(alpha: .12),
                    borderRadius: BorderRadius.circular(12),
                  ),
                  alignment: Alignment.center,
                  child: pending
                      ? SizedBox.square(
                          dimension: 18,
                          child: CircularProgressIndicator(
                            strokeWidth: 2,
                            color: tone,
                            value: MediaQuery.disableAnimationsOf(context)
                                ? .72
                                : null,
                          ),
                        )
                      : Icon(icon, color: tone, size: 23),
                ),
                const SizedBox(width: 11),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        title,
                        style: const TextStyle(
                          fontSize: 17,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                      if (!pending &&
                          server.isNotEmpty &&
                          server != 'CloudWork' &&
                          server != host)
                        Text(
                          server,
                          style: TextStyle(color: muted, fontSize: 14),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                    ],
                  ),
                ),
              ],
            ),
            const SizedBox(height: 10),
            Text(
              host,
              textDirection: TextDirection.ltr,
              style: TextStyle(
                color: colors.onSurface,
                fontSize: 14,
                fontWeight: FontWeight.w500,
                height: 1.45,
              ),
            ),
            const SizedBox(height: 13),
            if (!pending && untrusted) ...[
              Text(
                '请与「服务器设置」中的核对码比对',
                style: TextStyle(color: muted, height: 1.45, fontSize: 14),
              ),
              const SizedBox(height: 12),
              Container(
                padding: const EdgeInsets.symmetric(
                  vertical: 13,
                  horizontal: 10,
                ),
                decoration: BoxDecoration(
                  color: link.withValues(alpha: .08),
                  border: Border.all(color: link.withValues(alpha: .32)),
                  borderRadius: BorderRadius.circular(11),
                ),
                child: FittedBox(
                  fit: BoxFit.scaleDown,
                  child: Text(
                    code,
                    textDirection: TextDirection.ltr,
                    style: TextStyle(
                      color: link,
                      fontSize: 19,
                      fontFamily: 'Consolas',
                      fontWeight: FontWeight.w600,
                      letterSpacing: .3,
                    ),
                  ),
                ),
              ),
            ] else if (!pending && message.isNotEmpty)
              hintCard(
                message,
                warning: bad && !legacy,
                icon: ready
                    ? Icons.lock_outline_rounded
                    : Icons.info_outline_rounded,
              ),
            if (error.isNotEmpty) note(''),
          ],
        ),
      ),
      formActions(primary, secondary),
    ], maxHeight: untrusted ? 510 : 415);
  }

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
        if (onList && !currentSession || screen == _Screen.session) {
          send('hide');
        } else {
          back();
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
              key: ValueKey(screen),
              child: switch (screen) {
                _Screen.servers => picker(),
                _Screen.manual => manual(),
                _Screen.verify => verification(),
                _Screen.guide => guide(),
                _Screen.settings => settings(),
                _Screen.browser => browserSettings(),
                _Screen.authorize || _Screen.session => connection(),
              },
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
                            fontSize: 14,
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
    this.detail,
  });
  final Widget? detail;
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
                    fontSize: 14,
                    color: change == null ? muted : colors.onSurface,
                  ),
                ),
              ),
              if (detail != null)
                ConstrainedBox(
                  constraints: const BoxConstraints(maxWidth: 162),
                  child: detail!,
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
                  fontSize: 14,
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}
