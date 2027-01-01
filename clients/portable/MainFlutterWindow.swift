import Cocoa
import ApplicationServices
import CoreGraphics
import FlutterMacOS

// An AppKit window and menu bar for the shared Flutter panel. No local HTTP server.
final class MainFlutterWindow: NSWindow {
  private let process = Process()
  private let input = Pipe()
  private let output = Pipe()
  private var channel: FlutterBasicMessageChannel!
  private var item: NSStatusItem!
  private var toggle: NSMenuItem!
  private var pending = Data()
  private var paused = false
  private var closing = false
  private var ready = false
  private var accessTimer: Timer?
  private var lastAccess: [Bool]?

  override func awakeFromNib() {
    super.awakeFromNib()
    let controller = FlutterViewController()
    contentViewController = controller
    title = "CloudWork"
    titleVisibility = .hidden
    titlebarAppearsTransparent = true
    styleMask.insert(.fullSizeContentView)
    for kind in [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton] {
      standardWindowButton(kind)?.isHidden = true
    }
    minSize = NSSize(width: 380, height: 390)
    setContentSize(NSSize(width: 466, height: 610))
    center()
    isReleasedWhenClosed = false
    RegisterGeneratedPlugins(registry: controller)
    channel = FlutterBasicMessageChannel(name: "cloudwork/panel",
      binaryMessenger: controller.engine.binaryMessenger, codec: FlutterJSONMessageCodec.sharedInstance())
    channel.setMessageHandler { [weak self] raw, reply in
      defer { reply(nil) }
      guard let self = self, let m = raw as? [String: Any], let action = m["action"] as? String else { return }
      switch action {
      case "hide": self.performClose(nil)
      case "minimize": self.miniaturize(nil)
      case "maximize": self.zoom(nil); self.channel.sendMessage(["type": "window", "maximized": self.isZoomed])
      case "drag": if let event = NSApp.currentEvent { self.performDrag(with: event) }
      case "quit": self.quitApp()
      case "hostAccess", "hostWake": break // Native host events, not Flutter commands.
      default:
        if action == "ready" { self.ready = true; self.reportAccess() }
        self.send(m)
      }
    }
    let menu = NSMenu()
    item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    item.button?.title = "CW"
    item.button?.toolTip = "CloudWork"
    menu.autoenablesItems = false
    menu.addItem(withTitle: "显示 CloudWork", action: #selector(showPanel), keyEquivalent: "").target = self
    toggle = menu.addItem(withTitle: "暂停控制", action: #selector(changePause), keyEquivalent: "")
    toggle.target = self; toggle.isEnabled = false
    menu.addItem(withTitle: "系统权限设置", action: #selector(permissions), keyEquivalent: "").target = self
    menu.addItem(.separator())
    menu.addItem(withTitle: "退出", action: #selector(quitApp), keyEquivalent: "q").target = self
    item.menu = menu
    let center = NotificationCenter.default
    center.addObserver(self, selector: #selector(shutdown), name: NSApplication.willTerminateNotification, object: nil)
    center.addObserver(self, selector: #selector(visibleAgain), name: NSWindow.didBecomeKeyNotification, object: self)
    let login = CommandLine.arguments.contains("--login")
    let base = Bundle.main.resourceURL!.appendingPathComponent("client")
    process.executableURL = base.appendingPathComponent("node")
    process.arguments = [base.appendingPathComponent("clients/portable/panel.mjs").path] + (login ? ["--login"] : [])
    var env = ProcessInfo.processInfo.environment
    env["CW_CLIENT_ENTRY"] = Bundle.main.bundlePath
    env["CW_DRIVER"] = base.appendingPathComponent("driver/CuaDriver.app/Contents/MacOS/cua-driver").path
    env.removeValue(forKey: "CW_ENROLLMENT_PASSWORD")
    process.environment = env
    process.standardInput = input; process.standardOutput = output
    output.fileHandleForReading.readabilityHandler = { [weak self] file in
      let bytes = file.availableData
      if bytes.isEmpty { file.readabilityHandler = nil; return }
      DispatchQueue.main.async { self?.consume(bytes) }
    }
    process.terminationHandler = { [weak self] _ in
      DispatchQueue.main.async { self?.failed() }
    }
    do { try process.run() } catch { failed(); return }
    NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(hostWake(_:)),
      name: NSWorkspace.didWakeNotification, object: nil)
    accessTimer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
      self?.reportAccess()
    }
    if login { DispatchQueue.main.async { self.orderOut(nil) } }
  }

  // Never request TCC access or capture a frame from a background check.
  private func reportAccess() {
    guard ready, !closing else { return }
    let access = [AXIsProcessTrusted(), CGPreflightScreenCaptureAccess()]
    if access == lastAccess { return }
    lastAccess = access
    send(["action": "hostAccess", "accessibility": access[0], "screen": access[1]])
  }
  @objc private func hostWake(_ notification: Notification) {
    reportAccess()
    send(["action": "hostWake"])
  }
  private func send(_ message: [String: Any]) {
    guard !closing, process.isRunning, var data = try? JSONSerialization.data(withJSONObject: message) else { return }
    data.append(10)
    do { try input.fileHandleForWriting.write(contentsOf: data) } catch { failed() }
  }
  private func consume(_ data: Data) {
    pending.append(data)
    while let i = pending.firstIndex(of: 10) {
      let bytes = pending.prefix(upTo: i)
      pending.removeSubrange(...i)
      guard ready, let raw = try? JSONSerialization.jsonObject(with: bytes),
        let m = raw as? [String: Any], let type = m["type"] as? String else { continue }
      if ["accessPrompt", "error", "show"].contains(type) { showPanel() }
      if type == "status" {
        paused = m["state"] as? String == "paused"
        let online = m["state"] as? String == "online"
        toggle.isEnabled = online || paused
        toggle.title = paused ? "恢复连接" : "暂停控制"
        item.button?.title = paused ? "CW Ⅱ" : online ? "CW ●" : "CW"
      }
      channel.sendMessage(m)
    }
  }
  @objc private func permissions() {
    if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") {
      NSWorkspace.shared.open(url)
    }
  }
  @objc private func changePause() { send(["action": paused ? "resume" : "pause"]) }
  @objc private func visibleAgain() { if ready { channel.sendMessage(["type": "visibility", "visible": true]) } }
  @objc func showPanel() {
    NSApp.activate(ignoringOtherApps: true); makeKeyAndOrderFront(nil); visibleAgain()
  }
  override func performClose(_ sender: Any?) {
    orderOut(sender)
    if ready { channel.sendMessage(["type": "hidden"]); channel.sendMessage(["type": "visibility", "visible": false]) }
  }
  private func failed() {
    if closing { return }
    closing = true
    let alert = NSAlert(); alert.messageText = "CloudWork 无法启动或连接进程已退出"
    alert.informativeText = "请检查应用完整性和本机数据目录权限。"
    alert.runModal(); NSApp.terminate(nil)
  }
  @objc private func quitApp() { shutdown(); NSApp.terminate(nil) }
  @objc private func shutdown() {
    guard !closing else { return }
    accessTimer?.invalidate()
    NSWorkspace.shared.notificationCenter.removeObserver(self)
    send(["action": "quit"]); closing = true; input.fileHandleForWriting.closeFile()
  }
}
