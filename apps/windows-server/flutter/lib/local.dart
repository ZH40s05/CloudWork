part of 'main.dart';

extension _LocalScreens on _ServerPanelState {
  Widget _surface(Widget child, {double padding = 20}) => Container(
    padding: EdgeInsets.all(padding),
    decoration: BoxDecoration(
      color: colors.surface,
      borderRadius: BorderRadius.circular(13),
      border: Border.all(color: colors.outlineVariant),
    ),
    child: child,
  );

  Widget _section(IconData icon, String title) => Row(
    children: [
      Icon(icon, color: link, size: 19),
      const SizedBox(width: 9),
      Text(
        title,
        style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w600),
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
          style: TextStyle(fontSize: 14, color: colors.onSurface),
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
          else if (bind.text.trim().startsWith('127.'))
            Text('当前地址仅限本机访问。如需连接其他电脑，请设置局域网 IPv4。', style: caption)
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
                        ? () => _update(_resetFields)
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

  Widget _lifecycle(bool installed, bool running) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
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
            style: OutlinedButton.styleFrom(
              foregroundColor: dark
                  ? const Color(0xffff9195)
                  : const Color(0xffb82f3a),
            ),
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
      ],
    );
  }

  Widget _controls() {
    final running = status.running;
    final installed = status.installed;
    final canUpgrade = status.data['canUpgrade'] == true,
        rollback = status.data['rollback'] == true;
    final version = installed ? status.version : status.bundle;
    final issue = status.data['usbIssue'] as String? ?? '';
    final receiver = status.data['receiverFailed'] == true;
    return _surface(
      Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          _section(Icons.settings_outlined, '启动与维护'),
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
                          _update(() {
                            login = value;
                            edited = true;
                          });
                        }
                      },
              ),
            ],
          ),
          Text('开启后，登录当前账户时自动在后台启动服务。', style: caption),
          if (issue.isNotEmpty || receiver)
            Row(
              children: [
                Expanded(child: Text(issue.isNotEmpty ? issue : 'USB 接收主控未安装成功', style: caption)),
                IconButton(
                  tooltip: issue.isNotEmpty ? '重新安装 USB 组件' : '重新安装 USB 接收主控',
                  icon: const Icon(Icons.refresh_rounded, size: 19),
                  onPressed: busy || edited ? null : () => _send(issue.isNotEmpty ? 'retryUsb' : 'retryReceiver'),
                ),
              ],
            ),
          if (running)
            Padding(
              padding: const EdgeInsets.only(top: 14),
              child: OutlinedButton.icon(
                onPressed: busy ? null : () => _send('browser'),
                icon: const Icon(Icons.open_in_new, size: 16),
                label: const Text('在浏览器打开'),
              ),
            ),
          const Divider(height: 30),
          if (version.isNotEmpty)
            Row(
              children: [
                Text(installed ? '当前版本' : '安装包版本', style: caption),
                const Spacer(),
                Text(
                  'v$version',
                  style: const TextStyle(fontWeight: FontWeight.w600),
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

  Widget _service() => LayoutBuilder(
    builder: (context, size) {
      final wide = size.maxWidth >= 800;
      final installed = status.installed, running = status.running;
      final action = _Press(child: _lifecycle(installed, running));
      return SingleChildScrollView(
        key: const PageStorageKey("service-view"),
        padding: EdgeInsets.fromLTRB(
          wide ? 32 : 20,
          wide ? 24 : 16,
          wide ? 32 : 20,
          26,
        ),
        child: Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 1100),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 20,
                    vertical: 17,
                  ),
                  decoration: BoxDecoration(
                    color: subtle,
                    borderRadius: BorderRadius.circular(13),
                  ),
                  child: Row(
                    children: [
                      Container(
                        width: 40,
                        height: 40,
                        decoration: BoxDecoration(
                          color: health.withValues(alpha: .12),
                          borderRadius: BorderRadius.circular(10),
                        ),
                        child: Icon(
                          Icons.dns_outlined,
                          color: health,
                          size: 22,
                        ),
                      ),
                      const SizedBox(width: 15),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Row(
                              children: [
                                SizedBox(
                                  width: 14,
                                  height: 14,
                                  child: Center(
                                    child: AnimatedSwitcher(
                                      duration: _motion(context, 160),
                                      child: busy
                                          ? const SizedBox(
                                              width: 14,
                                              height: 14,
                                              child: CircularProgressIndicator(
                                                strokeWidth: 2,
                                              ),
                                            )
                                          : _dot(health),
                                    ),
                                  ),
                                ),
                                const SizedBox(width: 7),
                                Flexible(
                                  child: Text(
                                    busy
                                        ? '处理中'
                                        : running
                                        ? '服务运行中'
                                        : installed
                                        ? '服务已停止'
                                        : '尚未安装',
                                    style: const TextStyle(
                                      fontSize: 16,
                                      fontWeight: FontWeight.w600,
                                    ),
                                  ),
                                ),
                              ],
                            ),
                            const SizedBox(height: 4),
                            Text(
                              running
                                  ? status.bind.startsWith('127.')
                                        ? '仅允许本机连接 · 端口 ${status.device}'
                                        : '设备通过端口 ${status.device} 连接到这台电脑。'
                                  : installed
                                  ? '确认下方网络设置，启动后即可接入设备。'
                                  : '设置监听地址和端口，完成首次安装。',
                              style: caption,
                            ),
                          ],
                        ),
                      ),
                      const SizedBox(width: 14),
                      action,
                    ],
                  ),
                ),
                if (status.error.isNotEmpty)
                  Padding(
                    padding: const EdgeInsets.only(top: 15),
                    child: _notice(status.error, error: true),
                  ),
                const SizedBox(height: 17),
                if (wide)
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Expanded(flex: 11, child: _network()),
                      const SizedBox(width: 18),
                      Expanded(flex: 9, child: _controls()),
                    ],
                  )
                else ...[
                  _network(),
                  const SizedBox(height: 15),
                  _controls(),
                ],
              ],
            ),
          ),
        ),
      );
    },
  );
  Widget _guide() {
    final ip =
        status.bind.isNotEmpty &&
            status.bind != '0.0.0.0' &&
            !status.bind.startsWith('127.')
        ? status.bind
        : status.addresses.firstOrNull ?? '192.168.1.10';
    final tutorial = [
      (
        Icons.dns_outlined,
        status.installed ? '启动服务' : '安装服务',
        '在这台电脑上运行 CloudWork',
        '在「本机服务」中确认监听地址和端口，选择「${status.installed ? '启动服务' : '安装并启动'}」。启动后自动打开设备总览。',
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
        '第一次连接时，从侧栏打开「接入设备」，将服务器核对码与客户端显示的核对码逐组比对。',
        '完全一致后，再在客户端保存服务器。',
      ),
      (
        Icons.key_rounded,
        '接入密码',
        '绑定第一台设备',
        '从侧栏选择「接入设备」→「新建接入密码」。在客户端选择已保存的服务器，输入接入密码完成长期绑定。',
        '连接后，可在「设备总览」查看设备。',
      ),
      (
        Icons.keyboard_arrow_down_rounded,
        '托盘运行',
        '把服务留在后台',
        '将窗口最小化到系统托盘，设备仍可连接。要修改地址或停止服务，请从托盘返回「本机服务」。',
        '随时点击右上角的问号重新查看操作步骤。',
      ),
    ];
    final item = tutorial[step];
    final last = step == tutorial.length - 1;
    void done() => _navigate(status.running ? backTo : _Page.service);
    return LayoutBuilder(
      builder: (context, size) {
        final tight = size.maxHeight < 550;
        return SingleChildScrollView(
          padding: EdgeInsets.fromLTRB(
            tight ? 20 : 32,
            tight ? 16 : 26,
            tight ? 20 : 32,
            25,
          ),
          child: Center(
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 920),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      for (int i = 0; i < tutorial.length; i++)
                        Expanded(
                          child: Padding(
                            padding: const EdgeInsets.symmetric(horizontal: 3),
                            child: Semantics(
                              selected: step == i,
                              child: InkWell(
                                key: ValueKey("step-$i"),
                                onTap: () => _update(() => step = i),
                                borderRadius: BorderRadius.circular(7),
                                child: Column(
                                  children: [
                                    AnimatedContainer(
                                      duration: _motion(context, 180),
                                      curve: Curves.easeOutCubic,
                                      height: 4,
                                      decoration: BoxDecoration(
                                        color: i <= step
                                            ? colors.primary
                                            : colors.outlineVariant,
                                        borderRadius: BorderRadius.circular(2),
                                      ),
                                    ),
                                    const SizedBox(height: 10),
                                    Text(
                                      tutorial[i].$2,
                                      textAlign: TextAlign.center,
                                      style: caption.copyWith(
                                        fontSize: 13,
                                        fontWeight: i == step
                                            ? FontWeight.w600
                                            : null,
                                        color: i == step ? link : null,
                                      ),
                                    ),
                                    const SizedBox(height: 4),
                                  ],
                                ),
                              ),
                            ),
                          ),
                        ),
                    ],
                  ),
                  SizedBox(height: tight ? 22 : 42),
                  Center(
                    child: ConstrainedBox(
                      constraints: const BoxConstraints(maxWidth: 580),
                      child: Column(
                        children: [
                          _PageChange(
                            step,
                            Column(
                              children: [
                                Container(
                                  width: tight ? 52 : 74,
                                  height: tight ? 52 : 74,
                                  decoration: BoxDecoration(
                                    color: colors.primaryContainer,
                                    borderRadius: BorderRadius.circular(18),
                                  ),
                                  child: Icon(
                                    item.$1,
                                    color: link,
                                    size: tight ? 25 : 34,
                                  ),
                                ),
                                SizedBox(height: tight ? 14 : 22),
                                Text(
                                  item.$3,
                                  textAlign: TextAlign.center,
                                  style: const TextStyle(
                                    fontSize: 21,
                                    fontWeight: FontWeight.w600,
                                  ),
                                ),
                                const SizedBox(height: 11),
                                Text(
                                  item.$4,
                                  textAlign: TextAlign.center,
                                  style: const TextStyle(
                                    fontSize: 14,
                                    height: 1.7,
                                  ),
                                ),
                                const SizedBox(height: 11),
                                SelectableText(
                                  item.$5,
                                  textAlign: TextAlign.center,
                                  style: caption,
                                ),
                              ],
                            ),
                          ),
                          SizedBox(height: tight ? 19 : 36),
                          Row(
                            mainAxisAlignment: MainAxisAlignment.center,
                            children: [
                              if (step > 0) ...[
                                _Press(
                                  child: OutlinedButton(
                                    onPressed: () => _update(() => step--),
                                    child: const Text('上一步'),
                                  ),
                                ),
                                const SizedBox(width: 14),
                              ],
                              _Press(
                                child: FilledButton(
                                  onPressed: last
                                      ? done
                                      : () => _update(() => step++),
                                  child: Text(last ? '完成' : '下一步'),
                                ),
                              ),
                            ],
                          ),
                        ],
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ),
        );
      },
    );
  }
}
