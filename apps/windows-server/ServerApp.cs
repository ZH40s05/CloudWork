// Desktop host for the CloudWork Hub. Build with the pinned Flutter Windows embedder.
using System;
using System.IO;
using System.Text;
using System.Collections.Generic;
using System.Linq;
using System.Diagnostics;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Security.Principal;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using System.Web.Script.Serialization;
using Microsoft.Win32;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

static class Program {
    [DllImport("user32")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [STAThread] static void Main(string[] args) {
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch(EntryPointNotFoundException) {}
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        bool tray = args.Length == 1 && args[0] == "--tray";
        string instance = @"Local\CloudWork.Server.App." + WindowsIdentity.GetCurrent().User.Value;
        bool first;
        using(var signal = new EventWaitHandle(false,EventResetMode.AutoReset,instance,out first)) {
            if(!first) { if(!tray)signal.Set();return; }
            try {
                using(var host = new ServerWindow(tray)) {
                    var wait = ThreadPool.RegisterWaitForSingleObject(signal,delegate {
                        try { host.BeginInvoke(new Action(host.Restore)); } catch(InvalidOperationException) {}
                    },null,-1,false);
                    try { if(!tray)host.Show(); Application.Run(); } finally { wait.Unregister(null); }
                }
            } catch(Exception) {
                MessageBox.Show("启动失败，请完整解压 Windows 服务端压缩包。也可使用 windows-server.cmd -Action Menu 打开维护工具。","CloudWork 服务端",MessageBoxButtons.OK,MessageBoxIcon.Error);
            }
        }
    }
}

// Keep secrets in the Windows management process. Only a display model crosses
// the Flutter channel. The local management page uses the same session as the browser.
sealed class Hub {
    readonly string folder = AppDomain.CurrentDomain.BaseDirectory;
    readonly string root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"CloudWorkHub");
    public string Bundle,Version,Bind;
    public bool Installed,Running,Login,Rollback,CanUpgrade;
    public int Web=7575,Device=7576;
    public string[] Addresses;
    public string RunId="";
    public Hub() {
        Bundle=Version=Read(Path.Combine(folder,"package.json"))["version"].ToString();
        Addresses=NetworkInterface.GetAllNetworkInterfaces().Where(n=>n.OperationalStatus==OperationalStatus.Up)
            .SelectMany(n=>n.GetIPProperties().UnicastAddresses).Select(u=>u.Address)
            .Where(ip=>ip.AddressFamily==AddressFamily.InterNetwork&&!IPAddress.IsLoopback(ip))
            .Select(ip=>ip.ToString()).Distinct().ToArray();
        Bind=Addresses.FirstOrDefault()??"0.0.0.0";
    }
    static Dictionary<string,object> Read(string file) {
        return new JavaScriptSerializer().Deserialize<Dictionary<string,object>>(File.ReadAllText(file));
    }
    public string RunFile { get { return Path.Combine(root,"running.json"); } }
    public string ActiveId() {
        try {
            var record=Read(RunFile);
            string id=record["run"] as string;
            if(id==null||!System.Text.RegularExpressions.Regex.IsMatch(id,@"^[0-9a-f]{32}$"))return "";
            using(var process=Process.GetProcessById((int)record["id"])) {
                if(!process.HasExited && process.StartTime.ToUniversalTime().Ticks.ToString()==(string)record["started"])return id;
            }
        } catch(Exception) {}
        return "";
    }
    public Uri AdminLink() {
        if(!Running||String.IsNullOrEmpty(RunId)||RunId!=ActiveId())throw new InvalidOperationException();
        string link=File.ReadAllText(Path.Combine(root,RunId+".admin")).Trim();
        if(!System.Text.RegularExpressions.Regex.IsMatch(link,"^http://127[.]0[.]0[.]1:"+Web+"/#[a-zA-Z0-9_-]{32}$"))throw new InvalidDataException();
        return new Uri(link);
    }
    // Fixed command set; paths are resolved by the application, not by WebView.
    public void Invoke(string op,string options) {
        if(op=="Status"&&!File.Exists(Path.Combine(root,"cloudwork-hub.json"))) {
            Installed=Running=Login=Rollback=CanUpgrade=false;RunId="";return;
        }
        var psi=new ProcessStartInfo {
            FileName=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System),"WindowsPowerShell","v1.0","powershell.exe"),
            WorkingDirectory=folder,UseShellExecute=false,CreateNoWindow=true,RedirectStandardOutput=true,RedirectStandardError=true,
            Arguments="-NoProfile -NonInteractive -ExecutionPolicy Bypass -File \""+Path.Combine(folder,"windows-server.ps1")+"\" -Action "+op+options
        };
        using(var p=Process.Start(psi)) {
            // A running service may inherit a pipe handle. Read one JSON line, never wait for EOF.
            var line=p.StandardOutput.ReadLineAsync();
            p.ErrorDataReceived+=delegate {};p.BeginErrorReadLine();
            if(!p.WaitForExit(110000))throw new TimeoutException();
            if(p.ExitCode!=0||!line.Wait(3000)||String.IsNullOrEmpty(line.Result))throw new InvalidOperationException();
            var result=new JavaScriptSerializer().Deserialize<Dictionary<string,object>>(line.Result);
            Installed=true;Running=(bool)result["running"];Login=(bool)result["login"];Rollback=(bool)result["rollback"];
            Version=(string)result["version"];Bind=(string)result["bind"];Web=(int)result["web"];Device=(int)result["device"];
            CanUpgrade=new System.Version(Bundle)>new System.Version(Version)&&!folder.StartsWith(root+Path.DirectorySeparatorChar,StringComparison.OrdinalIgnoreCase);
            RunId=Running?ActiveId():"";
        }
    }
    public static string Ports(Dictionary<string,object> msg) {
        string bind=(string)msg["bind"];IPAddress ip;int web=(int)msg["web"],device=(int)msg["device"];
        if(!IPAddress.TryParse(bind,out ip)||ip.AddressFamily!=AddressFamily.InterNetwork||bind!=ip.ToString()
            ||bind=="127.0.0.1"||web==device||web<1||web>65535||device<1||device>65535)throw new ArgumentException();
        return " -Bind "+bind+" -WebPort "+web+" -DevicePort "+device;
    }
}

sealed class ServerWindow : Form {
    const string Dll="flutter_windows.dll", Channel="cloudwork/server";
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
    [DllImport("user32")] static extern bool SetWindowPos(IntPtr window,IntPtr after,int x,int y,int width,int height,uint flags);
    readonly JavaScriptSerializer json=new JavaScriptSerializer();
    readonly Callback callback;
    readonly Hub hub=new Hub();
    readonly NotifyIcon notify;
    readonly ContextMenuStrip menu=new ContextMenuStrip();
    readonly System.Windows.Forms.Timer timer=new System.Windows.Forms.Timer { Interval=5000 };
    readonly ToolStripMenuItem service,login;
    IntPtr controller,child,messenger;
    WebView2 browser;
    string activeRun="",error="",webError="";
    bool ready,busy,showWeb,webReady,exiting,guideDone,initialized;
    const string Preferences=@"Software\CloudWork\ServerUI";
    public ServerWindow(bool startHidden) {
        Text="CloudWork 服务端";StartPosition=FormStartPosition.CenterScreen;
        AutoScaleMode=AutoScaleMode.None;BackColor=Color.FromArgb(246,248,251);
        Icon=System.Drawing.Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        callback=Receive;var parent=Handle;
        var work=Screen.FromControl(this).WorkingArea;double scale=GetDpiForWindow(parent)/96.0;
        MinimumSize=new Size(Math.Min(work.Width,(int)(920*scale)),Math.Min(work.Height,(int)(620*scale)));
        Size=new Size(Math.Min(work.Width,(int)(1230*scale)),Math.Min(work.Height,(int)(824*scale)));
        Location=new Point(work.Left+(work.Width-Width)/2,work.Top+(work.Height-Height)/2);
        guideDone=Convert.ToInt32(Registry.GetValue(@"HKEY_CURRENT_USER\"+Preferences,"Tutorial1",0))==1;
        menu.Items.Add("打开管理工作台",null,delegate{Navigate("admin");});
        menu.Items.Add("本机服务",null,delegate{Navigate("service");});
        service=new ToolStripMenuItem("启动服务",null,delegate {
            if(!hub.Installed){Navigate("service");return;}
            if(!hub.Running||Confirm("停止服务将断开已连接的设备。现在停止？"))Run(hub.Running?"Stop":"Start","",false);
        });menu.Items.Add(service);
        login=new ToolStripMenuItem("登录 Windows 时启动",null,delegate{Run(hub.Login?"LoginOff":"LoginOn","",false);});
        menu.Items.Add(login);menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("新手引导",null,delegate{Navigate("guide");});
        menu.Items.Add("退出管理应用",null,delegate{
            if(busy){Restore();return;}
            if(hub.Running&&!Confirm("退出后服务会继续运行。要结束服务，请先选择“停止服务”。继续退出应用？"))return;
            exiting=true;Close();Application.ExitThread();
        });
        notify=new NotifyIcon { Icon=Icon,Text=Text,ContextMenuStrip=menu,Visible=true };
        notify.DoubleClick+=delegate {Restore();};
        timer.Tick+=delegate {
            if(!busy&&initialized&&(hub.ActiveId()!=hub.RunId||(!hub.Running&&Visible&&++idleChecks>=4))) {
                idleChecks=0;Run("Status","",false);
            }
        };timer.Start();
        if(!startHidden)InitFlutter();
        Run("Status","",false);
    }
    int idleChecks;
    bool Confirm(string message) {return MessageBox.Show(this,message,Text,MessageBoxButtons.YesNo,MessageBoxIcon.Question,MessageBoxDefaultButton.Button2)==DialogResult.Yes;}
    void InitFlutter() {
        if(controller!=IntPtr.Zero)return;
        var parent=Handle;
        var data=Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"data");
        var props=new Properties{assets=Path.Combine(data,"flutter_assets"),icu=Path.Combine(data,"icudtl.dat"),aot=Path.Combine(data,"app.so")};
        var engine=FlutterDesktopEngineCreate(ref props);
        if(engine==IntPtr.Zero)throw new Exception("Flutter 引擎初始化失败");
        messenger=FlutterDesktopEngineGetMessenger(engine);
        FlutterDesktopMessengerSetCallback(messenger,Channel,callback,IntPtr.Zero);
        controller=FlutterDesktopViewControllerCreate(ClientSize.Width,ClientSize.Height,engine);
        if(controller==IntPtr.Zero)throw new Exception("Flutter 窗口初始化失败");
        child=FlutterDesktopViewGetHWND(FlutterDesktopViewControllerGetView(controller));
        SetParent(child,parent);
        Arrange();FlutterDesktopViewControllerForceRedraw(controller);
    }
    public void Restore() {
        InitFlutter();Show();
        if(WindowState==FormWindowState.Minimized)WindowState=FormWindowState.Normal;
        Activate();if(!webReady||!showWeb)SetFocus(child);
        Arrange();
    }
    string pendingPage;
    void Navigate(string page) {
        Restore();if(!ready){pendingPage=page;return;}
        Emit(new { @event="navigate",page });
    }
    protected override void OnFormClosing(FormClosingEventArgs e) {
        if(!exiting && e.CloseReason==CloseReason.UserClosing){e.Cancel=true;Hide();return;}
        base.OnFormClosing(e);
    }
    protected override void OnResize(EventArgs e) {
        base.OnResize(e);
        if(WindowState==FormWindowState.Minimized && Visible && notify!=null)Hide();
        Arrange();
    }
    protected override void OnVisibleChanged(EventArgs e) {base.OnVisibleChanged(e);Arrange();}
    protected override void WndProc(ref Message m) {
        IntPtr result;
        if(controller!=IntPtr.Zero&&FlutterDesktopViewControllerHandleTopLevelWindowProc(controller,m.HWnd,(uint)m.Msg,m.WParam,m.LParam,out result)!=0){m.Result=result;return;}
        base.WndProc(ref m);
        if(m.Msg==0x02E0)Arrange();
    }
    void Arrange() {
        bool active=Visible&&WindowState!=FormWindowState.Minimized;
        if(child!=IntPtr.Zero && active)MoveWindow(child,0,0,ClientSize.Width,ClientSize.Height,true);
        if(browser==null||browser.IsDisposed)return;
        bool visible=active&&showWeb&&webReady&&hub.Running;
        if(!visible){browser.Visible=false;return;}
        int h=(int)Math.Round(56*GetDpiForWindow(Handle)/96.0);
        browser.Bounds=new Rectangle(0,h,ClientSize.Width,Math.Max(1,ClientSize.Height-h));
        browser.Visible=true;
        SetWindowPos(browser.Handle,IntPtr.Zero,0,0,0,0,0x13); // Above Flutter, without activation.
    }
    void ResetWeb() {
        var old=browser; browser=null;webReady=false;webError="";
        if(old!=null){Controls.Remove(old);old.Dispose();}
    }
    void WebFailure(WebView2 view) {
        if(browser!=view||IsDisposed)return;
        webReady=false;webError="内嵌管理页未能打开。请检查 Edge WebView2 运行时，或使用浏览器。";
        Arrange();Report();
    }
    async void OpenWeb() {
        if(browser!=null||!hub.Running||!showWeb||busy||IsDisposed)return;
        WebView2 view=null;
        try {
            var link=hub.AdminLink();
            var dir=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"CloudWorkHub","WebView");
            view=browser=new WebView2 { Visible=false,AllowExternalDrop=false };
            Controls.Add(view);
            var env=await CoreWebView2Environment.CreateAsync(null,dir);
            if(view!=browser||IsDisposed)return;
            var options=env.CreateCoreWebView2ControllerOptions();options.IsInPrivateModeEnabled=true;
            await view.EnsureCoreWebView2Async(env,options);
            if(view!=browser||IsDisposed)return;
            var core=view.CoreWebView2;
            core.Settings.AreDevToolsEnabled=false;core.Settings.AreDefaultContextMenusEnabled=false;
            core.Settings.IsWebMessageEnabled=false;core.Settings.AreHostObjectsAllowed=false;
            core.Settings.IsPasswordAutosaveEnabled=false;core.Settings.IsGeneralAutofillEnabled=false;
            core.Settings.IsStatusBarEnabled=false;
            core.NewWindowRequested+=(s,e)=>{e.Handled=true;};
            core.PermissionRequested+=(s,e)=>{e.State=CoreWebView2PermissionState.Deny;};
            core.NavigationStarting+=(s,e)=>{
                Uri dest;
                if(!Uri.TryCreate(e.Uri,UriKind.Absolute,out dest)||dest.Scheme!="http"||dest.Host!="127.0.0.1"||dest.Port!=link.Port||dest.AbsolutePath!="/"||dest.UserInfo!="")e.Cancel=true;
            };
            core.NavigationCompleted+=(s,e)=>{
                if(browser!=view||IsDisposed)return;
                if(!e.IsSuccess){WebFailure(view);return;}
                webReady=true;webError="";Arrange();Report();
            };
            core.ProcessFailed+=(s,e)=>{if(e.ProcessFailedKind==CoreWebView2ProcessFailedKind.BrowserProcessExited||e.ProcessFailedKind==CoreWebView2ProcessFailedKind.RenderProcessExited)WebFailure(view);};
            if(hub.RunId!=hub.ActiveId()){WebFailure(view);return;}
            core.Navigate(link.AbsoluteUri);
        } catch(Exception) { WebFailure(view); }
    }
    void Report() {
        if(IsDisposed||exiting)return;
        service.Text=!hub.Installed?"设置服务":hub.Running?"停止服务":"启动服务";
        service.Enabled=!busy;login.Enabled=!busy&&hub.Installed;login.Checked=hub.Login;
        notify.Text=Text+" · "+(!initialized?"正在连接":!hub.Installed?"未安装":hub.Running?"运行中":"已停止");
        if(!initialized)return;
        Emit(new { @event="state",installed=hub.Installed,running=hub.Running,version=hub.Version,bundle=hub.Bundle,bind=hub.Bind,
            web=hub.Web,device=hub.Device,addresses=hub.Addresses,login=hub.Login,rollback=hub.Rollback,canUpgrade=hub.CanUpgrade,busy,guideDone,webReady,webError,error });
    }
    async void Run(string op,string options,bool withLogin) {
        if(busy||exiting)return;
        busy=true;error="";Report();
        if(op=="Stop"||op=="Upgrade"||op=="Rollback")ResetWeb();
        string step=op;
        try {
            await Task.Run(()=>{
                try {
                    hub.Invoke(op,options);
                    if(op=="Install") {
                        step="Start";hub.Invoke(step,"");
                        if(withLogin){step="LoginOn";hub.Invoke(step,"");}
                    }
                } catch(TimeoutException) { throw; }
                catch(Exception) {
                    if(op!="Status")try{hub.Invoke("Status","");}catch(Exception){}
                    throw;
                }
            });
        } catch(Exception e) {
            if(e is TimeoutException)error="操作超过等待时间，请刷新服务状态。";
            else switch(step) {
                case "Start":error="启动失败。请检查绑定地址、端口占用和系统时间。";break;
                case "Configure":error="没有保存。请先停止服务，并检查端口和自动发现设置。";break;
                case "Install":error="安装失败。请检查压缩包是否解压完整，以及安装目录是否可用。";break;
                case "LoginOn":case "LoginOff":error="登录启动设置未更改，请检查当前用户的启动项。";break;
                case "Upgrade":case "Rollback":error="版本切换失败，请检查本机服务和备份状态。";break;
                default:error="未能确认服务状态。请检查管理器和数据目录，然后刷新。";break;
            }
        } finally {
            busy=false;initialized=true;
            if(!IsDisposed&&!exiting) {
                if(activeRun!=hub.RunId){ResetWeb();activeRun=hub.RunId;}
                Report();OpenWeb();
                if(error.Length>0&&!Visible)notify.ShowBalloonTip(3000,Text,error,ToolTipIcon.Warning);
            }
        }
    }
    void Receive(IntPtr source,ref MessageData data,IntPtr user) {
        try {
            if(data.length.ToUInt64()>8192)return;
            var bytes=new byte[(int)data.length.ToUInt32()];Marshal.Copy(data.data,bytes,0,bytes.Length);
            var msg=json.Deserialize<Dictionary<string,object>>(Encoding.UTF8.GetString(bytes));
            if(!IsDisposed&&msg!=null&&msg.ContainsKey("action"))BeginInvoke(new Action(()=>HandleAction(msg)));
        }catch(Exception){}
        finally{if(data.response!=IntPtr.Zero)FlutterDesktopMessengerSendResponse(source,data.response,IntPtr.Zero,UIntPtr.Zero);}
    }
    void HandleAction(Dictionary<string,object> msg) {
        if(IsDisposed||exiting)return;
        try {
            var op=msg["action"] as string;
            switch(op) {
                case "ready":
                    ready=true;Report();
                    if(pendingPage!=null){Navigate(pendingPage);pendingPage=null;}return;
                case "view":showWeb=(bool)msg["visible"];Arrange();OpenWeb();return;
                case "retryWeb":ResetWeb();OpenWeb();Report();return;
                case "guideDone":
                    guideDone=true;using(var key=Registry.CurrentUser.CreateSubKey(Preferences))key.SetValue("Tutorial1",1);Report();return;
            }
            if(busy)return;
            switch(op) {
                case "refresh":Run("Status","",false);break;
                case "browser":if(hub.Running)Run("Open","",false);break;
                case "install":if(!hub.Installed)Run("Install",Hub.Ports(msg),(bool)msg["login"]);break;
                case "configure":if(!hub.Running)Run("Configure",Hub.Ports(msg),false);break;
                case "start":Run("Start","",false);break;
                case "stop":Run("Stop","",false);break;
                case "login":Run((bool)msg["enabled"]?"LoginOn":"LoginOff","",false);break;
                case "upgrade":if(hub.CanUpgrade)Run("Upgrade","",false);break;
                case "rollback":if(hub.Rollback)Run("Rollback","",false);break;
            }
        } catch(Exception) {error="设置没有保存，请核对输入后重试。";Report();}
    }
    void Emit(object value) {
        if(!ready||controller==IntPtr.Zero)return;
        var bytes=Encoding.UTF8.GetBytes(json.Serialize(value));
        FlutterDesktopMessengerSend(messenger,Channel,bytes,(UIntPtr)bytes.Length);
    }
    protected override void Dispose(bool disposing) {
        if(disposing&&!IsDisposed) {
            exiting=true;timer.Dispose();ResetWeb();
            if(notify!=null){notify.Visible=false;notify.Dispose();}menu.Dispose();
            if(controller!=IntPtr.Zero) {
                ready=false;var old=controller;controller=child=IntPtr.Zero;
                FlutterDesktopMessengerSetCallback(messenger,Channel,null,IntPtr.Zero);FlutterDesktopViewControllerDestroy(old);
            }
        }
        base.Dispose(disposing);
    }
}
