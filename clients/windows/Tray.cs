using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using System.Web.Script.Serialization;
using Microsoft.Win32;
using System.Runtime.InteropServices;

sealed class Tray : ApplicationContext {
    const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    readonly string home = AppDomain.CurrentDomain.BaseDirectory;
    readonly ActivityDisplay activity=new ActivityDisplay();
    readonly NotifyIcon icon = new NotifyIcon();
    readonly Control dispatch = new Control();
    Process worker;
    DateTime restartWindow;
    int restarts;
    readonly JavaScriptSerializer json = new JavaScriptSerializer();
    readonly ToolStripMenuItem state = new ToolStripMenuItem("启动中…");
    readonly ToolStripMenuItem pause = new ToolStripMenuItem("暂停");
    readonly ToolStripMenuItem disconnect = new ToolStripMenuItem("断开连接");
    readonly ToolStripMenuItem forget = new ToolStripMenuItem("移除服务器…");
    readonly ToolStripMenuItem silentUpdate = new ToolStripMenuItem("自动静默更新");
    readonly ToolStripMenuItem pair = new ToolStripMenuItem("主面板");
    StreamWriter pipe;
    Form pairing;
    bool paused, exiting, unattended, cancelRequested;
    [DllImport("user32.dll")] static extern bool DestroyIcon(IntPtr h);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr mode);

    const string GuardName=@"Local\CloudWork.Guard";
    const string ExtractName=@"Local\CloudWork.Extract";
    const string OnlineEvent=@"Local\CloudWork.UpgradeOnline.";
    static readonly string LocalData=Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
    static readonly string InstallRoot=Path.Combine(LocalData,"Programs","CloudWork");
    static bool Locked(string name){
        Mutex other;
        if(!Mutex.TryOpenExisting(name,out other))return false;
        other.Dispose();return true;
    }
    string updateId;
    // An unconfirmed upgrade candidate must still be able to exit on readiness timeout.
    void UpgradeExit(){
        if(exiting || paused || cancelRequested || usbBusy)return;
        if(mode!="online" && mode!="offline" && String.IsNullOrEmpty(updateId))return;
        if(mode=="online"){
            try{using(var online=EventWaitHandle.OpenExisting(OnlineEvent+Process.GetCurrentProcess().Id))online.Set();}
            catch(WaitHandleCannotBeOpenedException){}
        }
        ExitThread();
    }
    // Installer ABI: 0 absent, 10 disconnected, 11 reconnect, 1 busy.
    static int PrepareUpgrade(){
        string target=Path.Combine(InstallRoot,"CloudWork.exe");
        int mode=0;
        try {
            int session=Process.GetCurrentProcess().SessionId;
            foreach(var p in Process.GetProcessesByName("CloudWork"))using(p){
                try {
                    if(p.SessionId!=session || !String.Equals(p.MainModule.FileName,target,StringComparison.OrdinalIgnoreCase))continue;
                    if(mode!=0)return 1;
                    // Legacy trays without an exit event require manual exit. Never kill by name.
                    using(var online=new EventWaitHandle(false,EventResetMode.ManualReset,OnlineEvent+p.Id))
                    using(var quit=EventWaitHandle.OpenExisting(@"Local\CloudWork.Upgrade."+p.Id)){
                        online.Reset();quit.Set();
                        if(!p.WaitForExit(6000))return 1;
                        mode=10;
                        using(var key=Registry.CurrentUser.OpenSubKey(RunKey)){
                            string run=key==null?null:key.GetValue("CloudWork") as string;
                            if(online.WaitOne(0) && String.Equals(run,"\""+target+"\" --connect-cua",StringComparison.OrdinalIgnoreCase))mode=11;
                        }
                    }
                }catch(InvalidOperationException){if(!p.HasExited)throw;}
            }
            return RuntimeFree()?mode:1;
        }catch(Exception){return 1;}
    }
    static bool RuntimeFree(){
        var files=new[]{"CloudWork.exe","node.exe","CloudWorkProbe.exe","CloudWorkCapture.exe","CloudWorkUsbHelper.exe",
            "flutter_windows.dll",@"data\app.so",@"driver\cua-driver.exe",@"driver\cua-driver-uia.exe"};
        for(int attempt=0;attempt<100;attempt++){
            try {
                foreach(string file in files){
                    var path=Path.Combine(InstallRoot,file);
                    if(File.Exists(path))using(File.Open(path,FileMode.Open,FileAccess.ReadWrite,FileShare.None)){}
                }
                return true;
            }catch(IOException){Thread.Sleep(100);}
        }
        return false;
    }
    static string Fingerprint(string file){
        using(var hash=System.Security.Cryptography.SHA256.Create())
        using(var input=File.OpenRead(file))return BitConverter.ToString(hash.ComputeHash(input)).Replace("-","").ToLowerInvariant();
    }
    static bool Plain(string path){return (File.GetAttributes(path)&FileAttributes.ReparsePoint)==0;}
    static int GuardUpdate(string digest){
        bool first;
        using(var guard=new Mutex(true,GuardName,out first)){
            if(!first || Locked(ExtractName))return 1;
            return InstallUpdate(digest);
        }
    }
    static int InstallUpdate(string digest){
        string root=InstallRoot, exe=Path.Combine(root,"CloudWork.exe");
        var staging=new DirectoryInfo(AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar));
        string dir=staging.FullName,setup=Path.Combine(dir,"setup.exe");
        string data=Path.Combine(LocalData,"CloudWork"), updates=Path.Combine(data,"data","updates");
        string backups=Path.Combine(data,"backups"), backup=Path.Combine(backups,staging.Name);
        Guid ticket;
        if(!staging.Name.StartsWith("upgrade-",StringComparison.Ordinal) || !Guid.TryParseExact(staging.Name.Substring(8),"D",out ticket) ||
           !String.Equals(staging.Parent.FullName,updates,StringComparison.OrdinalIgnoreCase))return 1;
        foreach(string path in new[]{data,Path.Combine(data,"data"),updates,dir,setup,Path.GetDirectoryName(root),root,exe})
            if(!Plain(path))return 1;
        Directory.CreateDirectory(backups);
        if(!Plain(backups))return 1;
        // Retain the entire original tree outside the disposable download cache.
        string original=Fingerprint(Application.ExecutablePath);
        if(Fingerprint(exe)!=original || File.Exists(backup) || Directory.Exists(backup))return 1;
        const string entry=@"Software\Microsoft\Windows\CurrentVersion\Uninstall\CloudWork";
        using(var key=Registry.CurrentUser.OpenSubKey(entry)) {
            string version=key==null?null:key.GetValue("DisplayVersion") as string;
            if(String.IsNullOrEmpty(version))return 1;
            using(var hash=System.Security.Cryptography.SHA256.Create())
            using(var input=File.OpenRead(setup)){
                if(BitConverter.ToString(hash.ComputeHash(input)).Replace("-","").ToLowerInvariant()!=digest)return 1;
                int mode=PrepareUpgrade();
                if(mode!=10 && mode!=11)return 1;
                string args=mode==11?"--connect-cua":"--tray";
                bool moved=false;
                try {
                    if(!Plain(root) || !Plain(exe) || Fingerprint(exe)!=original)return 1;
                    Directory.Move(root,backup);moved=true;
                    var install=new ProcessStartInfo(setup,"/S"){UseShellExecute=false,WorkingDirectory=dir};
                    install.EnvironmentVariables["CW_GUARDED_SETUP"]="1";
                    using(var installer=Process.Start(install)){
                        installer.WaitForExit();
                        if(installer.ExitCode!=0)throw new IOException();
                    }
                    if(!Plain(root) || !Plain(exe))throw new IOException();
                    string cert=Path.Combine(backup,"development-public.pem");
                    if(File.Exists(cert) && Plain(cert) && !File.Exists(Path.Combine(root,"development-public.pem")))
                        File.Copy(cert,Path.Combine(root,"development-public.pem"));
                    string id=@"Local\CloudWork.Ready."+Guid.NewGuid().ToString("N");
                    using(var ready=new EventWaitHandle(false,EventResetMode.AutoReset,id)){
                        var start=new ProcessStartInfo(exe,args){UseShellExecute=false,WorkingDirectory=root};
                        start.EnvironmentVariables["CW_UPDATE_READY"]=id;
                        using(var child=Process.Start(start)){
                            if(!ready.WaitOne(45000) || child.WaitForExit(3000)){
                                // Only ask our own candidate to stop. Do not stop a replacement by path.
                                if(!child.HasExited){
                                    using(var quit=EventWaitHandle.OpenExisting(@"Local\CloudWork.Upgrade."+child.Id))quit.Set();
                                    if(!child.WaitForExit(6000))return 1;
                                }
                                throw new IOException();
                            }
                        }
                    }
                } catch {
                    if(moved){
                        string saved=Path.Combine(backup,"CloudWork.exe");
                        if(!Plain(backup) || !Plain(saved) || Fingerprint(saved)!=original)return 1;
                        if(Directory.Exists(root)){
                            if(!Plain(root) || !RuntimeFree())return 1;
                            Directory.Move(root,backup+"-failed");
                        }
                        Directory.Move(backup,root);
                        using(var restore=Registry.CurrentUser.CreateSubKey(entry))restore.SetValue("DisplayVersion",version);
                    }
                    if(!Plain(root) || !Plain(exe) || Fingerprint(exe)!=original)return 1;
                    var restart=new ProcessStartInfo(exe,args){UseShellExecute=false,WorkingDirectory=root};
                    restart.EnvironmentVariables["CW_ROLLED_BACK"]="1";
                    Process.Start(restart);
                    return 2;
                }
            }
        }
        try{File.Delete(setup);}catch(IOException){}
        return 0;
    }
    RegisteredWaitHandle activation;
    [STAThread] static void Main() {
        var args=Environment.GetCommandLineArgs();
        if(args.Length==2 && args[1]=="--prepare-upgrade"){Environment.ExitCode=PrepareUpgrade();return;}
        if(args.Length==3 && args[1]=="--guard-update"){try{Environment.ExitCode=GuardUpdate(args[2]);}catch{Environment.ExitCode=1;}return;}
        // Do not let a shortcut or recovery launch re-lock files during extraction.
        if(Locked(ExtractName))return;
        if(Locked(GuardName) && String.IsNullOrEmpty(Environment.GetEnvironmentVariable("CW_UPDATE_READY")) &&
           Environment.GetEnvironmentVariable("CW_ROLLED_BACK")!="1")return;
        // Layered surfaces and Screen.Bounds must refer to physical pixels on mixed-DPI desktops.
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch(EntryPointNotFoundException) {}
        bool first;
        using (var signal=new EventWaitHandle(false,EventResetMode.AutoReset,@"Local\CloudWork.ShowPanel"))
        using (var mutex = new Mutex(true, @"Local\CloudWork.Tray", out first)) {
            if (!first) { signal.Set(); return; }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            try {
                var tray=new Tray();
                tray.activation=ThreadPool.RegisterWaitForSingleObject(signal,(s,t)=>tray.Post(tray.Panel),null,Timeout.Infinite,false);
                using(var quit=new EventWaitHandle(false,EventResetMode.AutoReset,@"Local\CloudWork.Upgrade."+Process.GetCurrentProcess().Id)){
                    var watcher=ThreadPool.RegisterWaitForSingleObject(quit,(s,t)=>tray.Post(tray.UpgradeExit),null,Timeout.Infinite,false);
                    try{Application.Run(tray);}finally{watcher.Unregister(null);}
                }
            }
            catch (Exception e) { MessageBox.Show(e.Message, "CloudWork"); }
        }
    }

    static Icon Dot(Color color) {
        using (var bmp = new Bitmap(32,32)) using (var g = Graphics.FromImage(bmp))
        using (var brush = new SolidBrush(color)) using (var pen = new Pen(Color.White,3)) {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.FillEllipse(brush,1,1,30,30); g.DrawArc(pen,8,8,16,16,40,280);
            var handle = bmp.GetHicon();
            try { using (var i = Icon.FromHandle(handle)) return (Icon)i.Clone(); }
            finally { DestroyIcon(handle); }
        }
    }
    void PaintStatus(string text, Color c) {
        var old = icon.Icon; icon.Icon = Dot(c); if(old!=null) old.Dispose();
        state.Text=text; icon.Text="CloudWork Client · "+text;
    }
    void Tell(string message) { icon.ShowBalloonTip(5000,"CloudWork",message,ToolTipIcon.Info); }
    void Send(object data) {
        if(exiting) return;
        try { pipe.WriteLine(json.Serialize(data)); }
        catch(IOException) { var lost=worker;Post(()=>WorkerLost(lost)); }
    }
    void Unattended(bool enabled) {
        try {
            using (var key=Registry.CurrentUser.CreateSubKey(RunKey)) {
                if(!enabled) key.DeleteValue("CloudWork",false);
                else key.SetValue("CloudWork", "\""+Application.ExecutablePath+"\" --connect-cua");
                unattended=enabled;
            }
        } catch(Exception e) { MessageBox.Show(e.Message,"CloudWork"); }
    }
    void Post(Action a) {
        if(exiting) return;
        try { dispatch.BeginInvoke(a); } catch(InvalidOperationException) {}
    }
    bool usbBusy;
    void UsbAction(string operation){
        if(usbBusy || !ready)return;
        if(operation!="check"){
            if(mode!="offline"){Tell("请先断开连接，再维护 USB 组件。");return;}
            string notice=operation=="install"?"安装或修复 USB 助手服务并暂存导出驱动包？不会创建接收主控。":"移除 USB 助手服务？其他用户也会受影响。不会卸载系统驱动。";
            if(MessageBox.Show(notice+"\n此操作需要管理员授权，不会自动打开 USB 权限。","CloudWork · USB 组件",MessageBoxButtons.YesNo,MessageBoxIcon.Warning,MessageBoxDefaultButton.Button2)!=DialogResult.Yes)return;
        }
        usbBusy=true;Send(new {action="usbComponent",operation=operation});
    }
    Tray() {
        var handle=dispatch.Handle;
        var menu = new ContextMenuStrip();
        state.Enabled=forget.Enabled=pause.Enabled=disconnect.Enabled=false;
        menu.Items.Add(state);
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add(pair);var servers=menu.Items.Add("服务器…",null,delegate{Panel();if(window.Ready)window.Emit(new {type="pick"});else pickOnReady=true;});
        menu.Items.Add(pause);menu.Items.Add(disconnect);menu.Items.Add(forget);
        menu.Opening+=delegate{servers.Enabled=ready;pair.Visible=pairing==null||!pairing.ContainsFocus;pause.Visible=pause.Enabled;disconnect.Visible=disconnect.Enabled;forget.Visible=forget.Enabled;};
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("检查更新…",null,delegate{Send(new {action="update"});});
        silentUpdate.Click+=delegate{Send(new {action="silentUpdate",value=!silentUpdate.Checked});};
        menu.Items.Add(silentUpdate);
        var usbMenu=new ToolStripMenuItem("USB 组件");
        usbMenu.DropDownItems.Add("检查助手和接收主控",null,delegate{UsbAction("check");});
        usbMenu.DropDownItems.Add("安装或修复助手…",null,delegate{UsbAction("install");});
        usbMenu.DropDownItems.Add("移除助手…",null,delegate{UsbAction("remove");});
        menu.Items.Add(usbMenu);
        menu.Opening+=delegate{usbMenu.Enabled=ready && !usbBusy;};
        menu.Items.Add("桌面自检",null,delegate{DesktopCheck();});
        menu.Items.Add("退出",null,delegate{ ExitThread(); });
        icon.DoubleClick+=delegate{Panel();};
        forget.Click+=delegate{
            if(MessageBox.Show("断开并移除本机配对？服务器上的设备记录和备注会保留。","CloudWork Client",MessageBoxButtons.YesNo,MessageBoxIcon.Question,MessageBoxDefaultButton.Button2)==DialogResult.Yes)
                {cancelRequested=true;Send(new {action="forget"});}
        };
        pair.Click+=delegate{Panel();};
        pause.Click+=delegate{Send(new {action=paused?"resume":"pause"});};
        disconnect.Click+=delegate{cancelRequested=true;Send(new {action="disconnect"});};
        icon.ContextMenuStrip=menu;PaintStatus("启动中",Color.Gray);
        bool rolledBack=Environment.GetEnvironmentVariable("CW_ROLLED_BACK")=="1";
        Environment.SetEnvironmentVariable("CW_ROLLED_BACK",null);
        updateId=Environment.GetEnvironmentVariable("CW_UPDATE_READY");
        Environment.SetEnvironmentVariable("CW_UPDATE_READY",null);
        StartWorker();
        icon.Visible=true;
        var args=Environment.GetCommandLineArgs();
        if(args.Length>=2 && (args[1]=="--connect-cua"||args[1]=="--paused")) Send(new {action="reconnect",paused=args[1]=="--paused"});
        else if(args.Length==1) Panel();
        if(rolledBack)Tell("新版启动失败，已恢复旧版。");
    }
    void WorkerLost(Process old) {
        if(exiting||old!=worker)return;
        usbBusy=false;
        activity.Clear();
        if(DateTime.UtcNow-restartWindow>TimeSpan.FromMinutes(2)){restartWindow=DateTime.UtcNow;restarts=0;}
        if(++restarts>3){Tell("设备进程连续退出，请重新启动 CloudWork。");ExitThread();return;}
        bool resume=!cancelRequested && (paused||mode=="online"||mode=="retrying"||mode=="connecting");
        try {StartWorker();if(resume)Send(new {action="reconnect",paused=paused});}
        catch {ExitThread();}
        finally {old.Dispose();}
    }
    void StartWorker() {
        var current=worker=new Process();
        worker.StartInfo=new ProcessStartInfo(Path.Combine(home,"node.exe"),@"clients\windows\tray.mjs") {
            WorkingDirectory=home,CreateNoWindow=true,UseShellExecute=false,RedirectStandardInput=true,
            RedirectStandardOutput=true,RedirectStandardError=true,StandardOutputEncoding=new UTF8Encoding(false)
        };
        worker.EnableRaisingEvents=true;
        worker.OutputDataReceived+=(s,e)=>{if(e.Data!=null)Post(()=>{if(current==worker)Receive(e.Data);});};
        worker.ErrorDataReceived+=delegate{};
        worker.Exited+=delegate{Post(()=>WorkerLost(current));};
        worker.Start();
        pipe=new StreamWriter(worker.StandardInput.BaseStream,new UTF8Encoding(false)){AutoFlush=true};
        worker.BeginOutputReadLine();worker.BeginErrorReadLine();
    }
    void Receive(string line) {
        var m=json.Deserialize<Dictionary<string,object>>(line);
        switch((string)m["type"]) {
            case "activity":
                activity.Begin(m);
                Send(new {action="painted",id=m["id"],edge=m.ContainsKey("nativeRead")?activity.PrimaryEdge():0L});break;
            case "end":activity.End(Convert.ToInt32(m["id"]));break;
            case "idle":activity.Clear();break;
            case "usbComponent":usbBusy=false;MessageBox.Show((string)m["text"],"CloudWork · USB 组件");break;
            case "status":
                silentUpdate.Checked=(bool)m["silentUpdate"];
                lastStatus=line;mode=(string)m["state"]; paused=mode=="paused" || (m.ContainsKey("pauseRequested") && (bool)m["pauseRequested"]);
                pause.Text=paused?"恢复":"暂停";
                pause.Enabled=mode=="paused"||mode=="online";disconnect.Enabled=mode!="offline";
                ready=true;bound=(bool)m["bound"];
                bool desktop=(bool)m["cua"],foreground=(bool)m["foreground"];
                forget.Enabled=bound;
                state.ToolTipText=(string)m["host"];
                if(paused) PaintStatus("已暂停",Color.DarkOrange);
                else if(mode=="online") { if(!unattended && !cancelRequested) Unattended(true); PaintStatus(!desktop?"已连接 · 纯终端":foreground?"已连接 · 允许前台操作":"已连接 · 仅后台操作",Color.SeaGreen); }
                else if(mode=="retrying") PaintStatus("正在自动重连",Color.RoyalBlue);
                else if(mode=="connecting") PaintStatus("连接中",Color.RoyalBlue);
                else { if(cancelRequested){Unattended(false);cancelRequested=false;} PaintStatus("未连接",Color.SlateGray); }
                if(!String.IsNullOrEmpty(updateId)){
                    try{using(var ok=EventWaitHandle.OpenExisting(updateId))ok.Set();}catch(WaitHandleCannotBeOpenedException){}
                    updateId=null;
                }
                if(window!=null)window.Push(line);break;
            case "forgot":
                Unattended(false);if(window!=null)window.Push(line);
                Tell("已清除本机配对。");break;
            case "servers":case "address":case "invalidAddress":case "error":
                if(window!=null)window.Push(line);
                if((string)m["type"]=="error"&&(window==null||!window.Visible))Tell((string)m["text"]);break;
            case "updateAvailable":Tell((string)m["text"]+"。点击“检查更新”即可静默安装。");break;
            case "updateFailed":
            case "update":Tell((string)m["text"]);break;
        }
    }
    string mode="starting",lastStatus;
    bool ready,bound,pickOnReady;
    FlutterWindow window;
    void Panel(){
        if(window==null){
            window=new FlutterWindow(PanelCommand);pairing=window;
            window.FormClosing+=(s,e)=>{
                if(!exiting&&e.CloseReason==CloseReason.UserClosing){e.Cancel=true;window.Emit(new {type="hidden"});window.Hide();}
            };
        }
        window.Show();window.WindowState=FormWindowState.Normal;window.Activate();window.FocusView();
    }
    void PanelCommand(Dictionary<string,object> m){
        if(exiting)return;
        if(!m.ContainsKey("action"))return;
        switch((string)m["action"]){
            case "ready":
                window.Ready=true;window.Emit(new {type="info",machine=Environment.MachineName});
                if(lastStatus!=null)window.Push(lastStatus);
                if(pickOnReady){pickOnReady=false;window.Emit(new {type="pick"});}break;
            case "drag":window.DragHeader();break;
            case "minimize":window.WindowState=FormWindowState.Minimized;break;
            case "hide":window.Close();break;
            case "check":DesktopCheck();break;
            case "forget":forget.PerformClick();break;
            case "removeHistory":Send(m);break;
            case "removePair":case "switch":
                if(!bound)break;
                cancelRequested=true;Send(new {action=(string)m["action"]=="switch"?"switch":"forget",url=m["url"]});break;
            case "disconnect":disconnect.PerformClick();break;
            case "address":case "connect":case "permissions":case "discover":case "silentUpdate":case "update":case "pause":case "resume":Send(m);break;
        }
    }
    void DesktopCheck(){Process.Start(new ProcessStartInfo(Path.Combine(home,"clients","windows","CloudWork.cmd")){WorkingDirectory=home,UseShellExecute=true});}
    protected override void ExitThreadCore(){
        if(exiting)return;exiting=true;
        if(activation!=null)activation.Unregister(null);
        if(pairing!=null)pairing.Dispose();activity.Dispose();icon.Visible=false;icon.Dispose();
        try{pipe.WriteLine(json.Serialize(new {action="quit"}));}catch(IOException){}
        try{pipe.Close();}catch(IOException){}
        // EOF lets the worker finish cleanup; preflight fails closed if it is still busy.
        try{worker.WaitForExit(2500);}catch(InvalidOperationException){}
        worker.Dispose(); dispatch.Dispose(); base.ExitThreadCore();
    }
}

// Flutter 3.50 Windows desktop C ABI. The engine is lazy: login reconnect needs no UI.
sealed class FlutterWindow : Form {
    const string Dll="flutter_windows.dll", Channel="cloudwork/panel";
    [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)]
    struct Properties {
        public string assets,icu,aot;public IntPtr entry;public int argc;public IntPtr argv;
        public int gpu,thread,accessibility,impeller;public byte enableGpu;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct MessageData {public UIntPtr size;public IntPtr channel,data;public UIntPtr length;public IntPtr response;}
    delegate void Callback(IntPtr messenger,ref MessageData data,IntPtr user);
    [DllImport(Dll)] static extern IntPtr FlutterDesktopEngineCreate(ref Properties props);
    [DllImport(Dll)] static extern IntPtr FlutterDesktopEngineGetMessenger(IntPtr engine);
    [DllImport(Dll)] static extern IntPtr FlutterDesktopViewControllerCreate(int w,int h,IntPtr engine);
    [DllImport(Dll)] static extern IntPtr FlutterDesktopViewControllerGetView(IntPtr controller);
    [DllImport(Dll)] static extern IntPtr FlutterDesktopViewGetHWND(IntPtr view);
    [DllImport(Dll)] static extern void FlutterDesktopViewControllerDestroy(IntPtr controller);
    [DllImport(Dll)] static extern void FlutterDesktopViewControllerForceRedraw(IntPtr controller);
    [DllImport(Dll)] static extern void FlutterDesktopMessengerSetCallback(IntPtr messenger,string channel,Callback callback,IntPtr user);
    [DllImport(Dll)] static extern void FlutterDesktopMessengerSendResponse(IntPtr messenger,IntPtr response,IntPtr data,UIntPtr length);
    [DllImport(Dll)] static extern byte FlutterDesktopMessengerSend(IntPtr messenger,string channel,byte[] bytes,UIntPtr length);
    [DllImport(Dll)] static extern byte FlutterDesktopViewControllerHandleTopLevelWindowProc(IntPtr controller,IntPtr hwnd,uint msg,IntPtr w,IntPtr l,out IntPtr result);
    [DllImport("user32")] static extern IntPtr SetParent(IntPtr child,IntPtr parent);
    [DllImport("user32")] static extern IntPtr SetFocus(IntPtr hwnd);
    [DllImport("user32")] static extern bool MoveWindow(IntPtr hwnd,int x,int y,int width,int height,bool repaint);
    [DllImport("user32")] static extern uint GetDpiForWindow(IntPtr hwnd);
    readonly JavaScriptSerializer json=new JavaScriptSerializer();
    readonly Callback callback;readonly Action<Dictionary<string,object>> command;
    IntPtr controller,child,messenger;
    public bool Ready;
    [DllImport("user32")] static extern bool ReleaseCapture();
    [DllImport("user32")] static extern short GetKeyState(int key);
    [DllImport("user32")] static extern IntPtr SendMessage(IntPtr hwnd,uint msg,IntPtr w,IntPtr l);
    [DllImport("dwmapi")] static extern int DwmSetWindowAttribute(IntPtr hwnd,int attr,ref int value,int size);
    protected override CreateParams CreateParams {
        get {
            var p=base.CreateParams;
            p.Style|=0x20000; // WS_MINIMIZEBOX: keep taskbar minimize/restore.
            p.ClassStyle|=0x20000; // CS_DROPSHADOW for a borderless popup.
            return p;
        }
    }
    public void DragHeader(){
        // Only enter the native move loop while the primary button is held.
        if(!Visible||GetKeyState(1)>=0)return;
        var pos=Cursor.Position;ReleaseCapture();
        SendMessage(Handle,0xA1,new IntPtr(2),new IntPtr((pos.Y<<16)|(pos.X&65535))); // WM_NCLBUTTONDOWN / HTCAPTION
    }
    public FlutterWindow(Action<Dictionary<string,object>> handler){
        command=handler;callback=Receive;Text="CloudWork";StartPosition=FormStartPosition.CenterScreen;
        FormBorderStyle=FormBorderStyle.None;MaximizeBox=false;BackColor=Color.FromArgb(241,244,250);
        var parent=Handle;float scale=GetDpiForWindow(parent)/96f;ClientSize=new Size((int)(414*scale),(int)(460*scale));
        int round=2;DwmSetWindowAttribute(parent,33,ref round,sizeof(int)); // Windows 11; ignored on Windows 10.
        var data=Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"data");
        var props=new Properties{assets=Path.Combine(data,"flutter_assets"),icu=Path.Combine(data,"icudtl.dat"),aot=Path.Combine(data,"app.so")};
        var engine=FlutterDesktopEngineCreate(ref props);
        if(engine==IntPtr.Zero)throw new Exception("Flutter 引擎初始化失败");
        messenger=FlutterDesktopEngineGetMessenger(engine);
        FlutterDesktopMessengerSetCallback(messenger,Channel,callback,IntPtr.Zero);
        controller=FlutterDesktopViewControllerCreate(ClientSize.Width,ClientSize.Height,engine);
        if(controller==IntPtr.Zero)throw new Exception("Flutter 窗口初始化失败");
        child=FlutterDesktopViewGetHWND(FlutterDesktopViewControllerGetView(controller));
        SetParent(child,parent);ResizeView();FlutterDesktopViewControllerForceRedraw(controller);
    }
    void ResizeView(){if(child!=IntPtr.Zero)MoveWindow(child,0,0,ClientSize.Width,ClientSize.Height,true);}
    protected override void OnResize(EventArgs e){base.OnResize(e);ResizeView();}
    public void FocusView(){if(child!=IntPtr.Zero)SetFocus(child);}
    protected override void OnActivated(EventArgs e){base.OnActivated(e);FocusView();}
    protected override void WndProc(ref Message m){
        IntPtr result;
        if(controller!=IntPtr.Zero&&FlutterDesktopViewControllerHandleTopLevelWindowProc(controller,m.HWnd,(uint)m.Msg,m.WParam,m.LParam,out result)!=0){m.Result=result;return;}
        base.WndProc(ref m);
    }
    void Receive(IntPtr source,ref MessageData data,IntPtr user){
        try{
            if(data.length.ToUInt64()>65536)return;
            var bytes=new byte[(int)data.length.ToUInt32()];Marshal.Copy(data.data,bytes,0,bytes.Length);
            var message=json.Deserialize<Dictionary<string,object>>(Encoding.UTF8.GetString(bytes));
            if(!IsDisposed&&message!=null&&message.ContainsKey("action"))BeginInvoke(new Action(()=>command(message)));
        }catch(Exception e){Debug.WriteLine(e.Message);}
        finally{FlutterDesktopMessengerSendResponse(source,data.response,IntPtr.Zero,UIntPtr.Zero);}
    }
    public void Emit(object value){Push(json.Serialize(value));}
    public void Push(string line){
        if(!Ready||controller==IntPtr.Zero)return;var bytes=Encoding.UTF8.GetBytes(line);
        FlutterDesktopMessengerSend(messenger,Channel,bytes,(UIntPtr)bytes.Length);
    }
    protected override void Dispose(bool disposing){
        if(disposing&&controller!=IntPtr.Zero){
            Ready=false;var old=controller;controller=child=IntPtr.Zero;
            FlutterDesktopMessengerSetCallback(messenger,Channel,null,IntPtr.Zero);FlutterDesktopViewControllerDestroy(old);
        }
        base.Dispose(disposing);
    }
}

// A per-monitor, per-pixel alpha surface. No input hooks and no activation.
sealed class EdgeGlow : Form {
    const int Layered=0x80000, Transparent=0x20, NoActivate=0x08000000, ToolWindow=0x80;
    [StructLayout(LayoutKind.Sequential,Pack=1)]
    struct Blend { public byte op, flags, opacity, alpha; }
    [DllImport("user32.dll")] static extern bool UpdateLayeredWindow(IntPtr hwnd,IntPtr dst,ref Point pos,ref Size size,IntPtr dc,ref Point origin,int key,ref Blend blend,int flags);
    [DllImport("user32.dll")] static extern bool SetWindowDisplayAffinity(IntPtr hwnd,uint affinity);
    [DllImport("dwmapi.dll")] static extern int DwmFlush();
    // Windows applies affinity to every capturer. Never leave remote viewers excluded on a stalled read.
    static readonly bool canExclude=FileVersionInfo.GetVersionInfo(Path.Combine(Environment.SystemDirectory,"user32.dll")).FileBuildPart>=19041;
    bool excluded;
    public void DesktopRead(bool reading){
        if(!canExclude || excluded==reading)return;
        if(SetWindowDisplayAffinity(Handle,reading?0x11u:0u)){
            excluded=reading;
            if(reading)DwmFlush(); // Wait for composition before sending the painted acknowledgement.
        }
    }

    [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
    [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr dc,IntPtr obj);
    [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr obj);
    [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr dc);
    protected override bool ShowWithoutActivation {get{return true;}}
    protected override CreateParams CreateParams {
        get {var p=base.CreateParams;p.ExStyle|=Layered|Transparent|NoActivate|ToolWindow;return p;}
    }
    public EdgeGlow(Rectangle bounds){
        FormBorderStyle=FormBorderStyle.None;ShowInTaskbar=false;StartPosition=FormStartPosition.Manual;
        AutoScaleMode=AutoScaleMode.None;Bounds=bounds;TopMost=true;
    }
    internal static Bitmap Render(Size size,bool front){
        int w=size.Width,h=size.Height;
        var image=new Bitmap(w,h,System.Drawing.Imaging.PixelFormat.Format32bppPArgb);
        Color a=front?Color.FromArgb(36,98,255):Color.FromArgb(0,183,147);
        Color b=front?Color.FromArgb(80,209,255):Color.FromArgb(101,255,203);
        using(var g=Graphics.FromImage(image)){
            g.Clear(Color.Transparent);
            int depth=Math.Min(Math.Min(w,h)/2,Math.Max(14,Math.Min(44,h/48)));
            for(int i=0;i<depth;i++){
                double t=1.0-(double)i/depth;
                int alpha=i<2?230:(int)(135*t*t*t);
                using(var brush=new LinearGradientBrush(new Rectangle(0,0,w,h),Color.FromArgb(alpha,a),Color.FromArgb(alpha,b),24f))
                using(var pen=new Pen(brush))g.DrawRectangle(pen,i,i,w-1-2*i,h-1-2*i);
            }
            // The short caption also distinguishes the two states without color.
            string label=front?"AI 正在操控此电脑  ·  请暂勿操作":"AI 后台运行  ·  可用其他窗口";
            float px=Math.Max(13,Math.Min(21,h/80f));
            using(var font=new Font("Microsoft YaHei UI",px,FontStyle.Bold,GraphicsUnit.Pixel))
            using(var path=new GraphicsPath())
            using(var fill=new SolidBrush(Color.FromArgb(232,10,24,43)))
            using(var line=new Pen(b,1.4f))
            using(var dot=new SolidBrush(b)){
                var text=g.MeasureString(label,font);float height=text.Height+12,width=text.Width+46,x=(w-width)/2;
                g.SmoothingMode=SmoothingMode.AntiAlias;
                g.TextRenderingHint=System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
                path.AddArc(x,6,height,height,90,180);path.AddArc(x+width-height,6,height,height,270,180);path.CloseFigure();
                g.FillPath(fill,path);g.DrawPath(line,path);g.FillEllipse(dot,x+13,6+height/2-4,8,8);
                g.DrawString(label,font,Brushes.White,x+28,12);
            }
        }
        return image;
    }
    public void Display(bool front){
        var pos=Location;var size=Size;var origin=Point.Empty;
        var blend=new Blend{opacity=255,alpha=1};
        using(var image=Render(size,front)){
            IntPtr dc=CreateCompatibleDC(IntPtr.Zero),bmp=image.GetHbitmap(Color.FromArgb(0)),old=SelectObject(dc,bmp);
            try{
                if(!UpdateLayeredWindow(Handle,IntPtr.Zero,ref pos,ref size,dc,ref origin,0,ref blend,2))return;
            }finally{SelectObject(dc,old);DeleteObject(bmp);DeleteDC(dc);}
        }
        // Keep this input-transparent warning visible to remote viewers as well as local users.
        if(!Visible)Show();
    }
}

sealed class ActivityDisplay : IDisposable {
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd,uint flags);
    sealed class Call { public bool front; public long[] windows; public long until=long.MaxValue, excludeUntil; }
    readonly Dictionary<int,Call> calls=new Dictionary<int,Call>();
    readonly List<EdgeGlow> edges=new List<EdgeGlow>();
    readonly System.Windows.Forms.Timer tick=new System.Windows.Forms.Timer{Interval=120};
    readonly Stopwatch clock=Stopwatch.StartNew();
    bool? shown;
    public ActivityDisplay(){tick.Tick+=delegate{Refresh();};}
    static bool Risk(Call call){
        if(call.front)return true;
        if(call.windows==null)return false;
        var current=GetForegroundWindow();
        if(current==IntPtr.Zero)return true;
        foreach(long id in call.windows){
            var target=new IntPtr(id);
            if(!IsWindow(target)||GetAncestor(current,3)==GetAncestor(target,3))return true;
        }
        return false;
    }
    public long PrimaryEdge(){
        foreach(var edge in edges)
            if(edge.Visible && edge.Bounds==Screen.PrimaryScreen.Bounds)return edge.Handle.ToInt64();
        return 0;
    }
    public void Begin(Dictionary<string,object> m){
        var call=new Call{front=(string)m["mode"]=="foreground"};
        if(m.ContainsKey("desktopRead") && (bool)m["desktopRead"])call.excludeUntil=clock.ElapsedMilliseconds+2000;
        if(m.ContainsKey("windows")){
            var ids=new List<long>();
            foreach(object n in (System.Collections.IEnumerable)m["windows"])ids.Add(Convert.ToInt64(n));
            call.windows=ids.ToArray();
        }
        calls[Convert.ToInt32(m["id"])]=call;tick.Start();Refresh();
    }
    public void End(int id){
        Call call;if(!calls.TryGetValue(id,out call))return;
        call.until=clock.ElapsedMilliseconds+(Risk(call)?1800:650);
        if(call.excludeUntil!=0){call.excludeUntil=0;Refresh();}
    }
    void Refresh(){
        var expired=new List<int>();bool front=false, reading=false;
        long now=clock.ElapsedMilliseconds;
        foreach(var item in calls){
            if(item.Value.until<=now)expired.Add(item.Key);
            else {front|=Risk(item.Value);reading|=item.Value.excludeUntil>now;}
        }
        foreach(int id in expired)calls.Remove(id);
        if(calls.Count==0){Clear();return;}
        if(edges.Count==0)foreach(var screen in Screen.AllScreens)edges.Add(new EdgeGlow(screen.Bounds));
        foreach(var edge in edges){
            if(shown!=front)edge.Display(front);
            edge.DesktopRead(reading);
        }
        shown=front;
    }
    public void Clear(){
        tick.Stop();calls.Clear();shown=null;
        foreach(var edge in edges)edge.Dispose();edges.Clear();
    }
    public void Dispose(){Clear();tick.Dispose();}
}
