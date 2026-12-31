part of 'main.dart';

extension _WorkspaceShell on _ServerPanelState {
  Widget _tool(
    IconData icon,
    String label,
    VoidCallback? press, {
    String? id,
    bool danger = false,
    bool selected = false,
  }) {
    final button = IconButton(
      key: id == null ? null : ValueKey(id),
      tooltip: label,
      onPressed: press,
      style:
          IconButton.styleFrom(
            fixedSize: const Size(32, 32),
            minimumSize: const Size(32, 32),
            padding: EdgeInsets.zero,
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(8),
            ),
            foregroundColor: selected ? link : colors.onSurfaceVariant,
            backgroundColor: selected ? colors.primaryContainer : null,
            hoverColor: danger
                ? const Color(0xffd33046)
                : colors.onSurfaceVariant.withValues(alpha: .11),
          ).copyWith(
            foregroundColor: WidgetStateProperty.resolveWith(
              (s) => danger && s.contains(WidgetState.hovered)
                  ? Colors.white
                  : press == null
                  ? colors.onSurfaceVariant.withValues(alpha: .45)
                  : selected
                  ? link
                  : colors.onSurfaceVariant,
            ),
          ),
      icon: Icon(
        icon,
        size: id == 'maximize'
            ? 13
            : danger || id == 'minimize'
            ? 16
            : 18,
      ),
    );
    if (press == null || danger || id == 'minimize' || id == 'maximize')
      return button;
    return _Press(child: button);
  }

  Widget _titleBar() {
    final inPanel = page == _Page.admin;
    final width = MediaQuery.sizeOf(context).width;
    final narrow = width < 675;
    final compact = inPanel && width < 900;
    final inset = inPanel && status.webReady && !maximized ? 6.0 : 0.0;
    Widget drag(Widget child) => GestureDetector(
      behavior: HitTestBehavior.opaque,
      onDoubleTap: () => _send('maximize'),
      onPanStart: (_) => _send('drag'),
      child: child,
    );
    return SizedBox(
      key: const ValueKey("toolbar"),
      height: toolbarHeight + 2 * inset,
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (status.running && !inPanel)
            _tool(
              Icons.arrow_back_rounded,
              '返回管理页',
              confirming ? null : () => _navigate(_Page.admin),
              id: 'admin',
            ),
          Expanded(
            child: drag(
              Align(
                alignment: Alignment.centerLeft,
                child: Padding(
                  padding: const EdgeInsets.only(left: 15),
                  child: Text(
                    inPanel
                        ? ''
                        : page == _Page.guide
                        ? '入门指南'
                        : '本机服务',
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(
                      fontSize: 17,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
              ),
            ),
          ),
          if (page == _Page.guide)
            Center(
              child: TextButton(
                onPressed: () =>
                    _navigate(status.running ? backTo : _Page.service),
                child: Text(onboarding ? '跳过教程' : '返回'),
              ),
            ),
          if (page == _Page.service)
            _tool(
              Icons.refresh_rounded,
              '刷新状态',
              busy ? null : () => _send('refresh'),
            ),
          if (compact)
            _tool(
              Icons.dns_outlined,
              '本机服务',
              !received || modal || confirming
                  ? null
                  : () => _navigate(_Page.service),
              id: 'service',
            )
          else if (page != _Page.service)
            Center(
              child: SizedBox(
                width: 94,
                child: TextButton.icon(
                  key: const ValueKey('service'),
                  onPressed: !received || modal || confirming
                      ? null
                      : () => _navigate(_Page.service),
                  style: TextButton.styleFrom(
                    foregroundColor: colors.onSurfaceVariant,
                    padding: const EdgeInsets.symmetric(horizontal: 6),
                  ),
                  icon: _dot(health),
                  label: const FittedBox(
                    fit: BoxFit.scaleDown,
                    child: Text('本机服务', maxLines: 1),
                  ),
                ),
              ),
            ),
          Row(
            children: [
              if (status.running && !narrow && !compact)
                _tool(
                  Icons.open_in_new_rounded,
                  '在浏览器打开',
                  busy ? null : () => _send('browser'),
                  id: 'browser',
                ),
              if (!inPanel && !narrow)
                _tool(
                  dark ? Icons.light_mode_outlined : Icons.dark_mode_outlined,
                  dark ? '切换到浅色' : '切换到深色',
                  _toggleTheme,
                  id: 'theme',
                ),
              _tool(
                Icons.help_outline_rounded,
                '新手教程  F1',
                modal || !received ? null : () => _navigate(_Page.guide),
                id: 'guide',
                selected: page == _Page.guide,
              ),
              SizedBox(
                height: 16,
                child: VerticalDivider(
                  width: narrow || compact ? 14 : 26,
                  color: colors.outlineVariant,
                ),
              ),
              _tool(
                Icons.remove_rounded,
                '最小化',
                () => _send('minimize'),
                id: 'minimize',
              ),
              _tool(
                maximized
                    ? Icons.filter_none_rounded
                    : Icons.crop_square_rounded,
                maximized ? '还原' : '最大化',
                () => _send('maximize'),
                id: 'maximize',
              ),
              _tool(
                Icons.close_rounded,
                '收起到托盘',
                () => _send('hide'),
                id: 'hide',
                danger: true,
              ),
              const SizedBox(width: 14),
            ],
          ),
        ],
      ),
    );
  }

  Widget _dot(Color color, [double size = 7]) => Container(
    width: size,
    height: size,
    decoration: BoxDecoration(shape: BoxShape.circle, color: color),
  );
}

Duration _motion(BuildContext context, int ms) =>
    MediaQuery.disableAnimationsOf(context)
    ? Duration.zero
    : Duration(milliseconds: ms);

class _PageChange extends StatelessWidget {
  const _PageChange(this.identity, this.child, {this.fill = false});
  final Object identity;
  final Widget child;
  final bool fill;
  static Widget _transition(Widget w, Animation<double> progress) =>
      FadeTransition(
        opacity: progress,
        child: SlideTransition(
          position: Tween<Offset>(
            begin: const Offset(.055, 0),
            end: Offset.zero,
          ).animate(progress),
          child: w,
        ),
      );
  @override
  Widget build(BuildContext context) {
    final duration = _motion(context, 240);
    // A solid page plane prevents the old page title and controls showing
    // through a transparent incoming layout, especially in dark mode.
    final current = KeyedSubtree(
      key: ValueKey(identity),
      child: ColoredBox(
        color: Theme.of(context).scaffoldBackgroundColor,
        child: child,
      ),
    );
    if (duration == Duration.zero) return current;
    return ClipRect(
      child: AnimatedSwitcher(
        duration: duration,
        reverseDuration: _motion(context, 120),
        switchInCurve: Curves.easeOutCubic,
        switchOutCurve: Curves.easeInCubic,
        transitionBuilder: _transition,
        layoutBuilder: (active, old) => Stack(
          fit: fill ? StackFit.expand : StackFit.loose,
          alignment: Alignment.topCenter,
          children: [
            for (final w in old)
              ExcludeSemantics(
                child: ExcludeFocus(child: IgnorePointer(child: w)),
              ),
            ?active,
          ],
        ),
        child: current,
      ),
    );
  }
}

// Scale the artwork inside a stable hit target. No Material splash on desktop.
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
    onExit: (_) => setState(() {
      over = false;
      down = false;
    }),
    child: Listener(
      onPointerDown: (_) => setState(() => down = true),
      onPointerUp: (_) => setState(() => down = false),
      onPointerCancel: (_) => setState(() => down = false),
      child: AnimatedScale(
        duration: _motion(context, 160),
        curve: Curves.easeOutCubic,
        scale: MediaQuery.disableAnimationsOf(context)
            ? 1
            : down
            ? .96
            : over
            ? 1.012
            : 1,
        child: widget.child,
      ),
    ),
  );
}
