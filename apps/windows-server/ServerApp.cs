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
        if(args.Length==1&&(args[0]=="--receiver-admin"||args[0]=="--receiver-check")){
            Environment.ExitCode=Receiver.Run(args[0]);return;
        }
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch(EntryPointNotFoundException) {}
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        bool tray = args.Length == 1 && args[0] == "--tray";
        const string prefix=@"Local\CloudWork.Server.App.";
        string user=WindowsIdentity.GetCurrent().User.Value;
        string instance=prefix+user;
        try { using(EventWaitHandle.OpenExisting(prefix+"Installing."+user))return; }
        catch(WaitHandleCannotBeOpenedException) {}
        bool first;
        using(var signal = new EventWaitHandle(false,EventResetMode.AutoReset,instance,out first)) {
            if(!first) { if(!tray)signal.Set();return; }
            try {
                using(var host = new ServerWindow(tray))
                using(var quit = new EventWaitHandle(false,EventResetMode.AutoReset,prefix+"Upgrade."+user+"."+Process.GetCurrentProcess().Id)) {
                    var wait = ThreadPool.RegisterWaitForSingleObject(signal,delegate {
                        try { host.BeginInvoke(new Action(host.Restore)); } catch(InvalidOperationException) {}
                    },null,-1,false);
                    var shutdown=ThreadPool.RegisterWaitForSingleObject(quit,delegate {
                        try { host.BeginInvoke(new Action(host.ExitForSetup)); } catch(InvalidOperationException) {}
                    },null,-1,false);
                    try { if(!tray)host.Show(); Application.Run(); } finally { shutdown.Unregister(null);wait.Unregister(null); }
                }
            } catch(Exception) {
                MessageBox.Show("请检查应用文件是否完整，或使用安装程序重新安装。","CloudWork 服务端启动失败",MessageBoxButtons.OK,MessageBoxIcon.Error);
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
    bool ready,busy,holdSetup,showWeb,webReady,exiting,guideDone,initialized;
    const string Preferences=@"Software\CloudWork\ServerUI";
    public ServerWindow(bool startHidden) {
        Text="CloudWork 服务端";StartPosition=FormStartPosition.CenterScreen;
        AutoScaleMode=AutoScaleMode.None;BackColor=Color.FromArgb(246,248,251);
        Icon=System.Drawing.Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        callback=Receive;var parent=Handle;
        var work=Screen.FromControl(this).WorkingArea;double scale=GetDpiForWindow(parent)/96.0;
        int round=2;DwmSetWindowAttribute(parent,33,ref round,sizeof(int));
        Size=new Size(Math.Min(work.Width,(int)(1230*scale)),Math.Min(work.Height,(int)(824*scale)));
        Location=new Point(work.Left+(work.Width-Width)/2,work.Top+(work.Height-Height)/2);
        guideDone=Convert.ToInt32(Registry.GetValue(@"HKEY_CURRENT_USER\"+Preferences,"Tutorial1",0))==1;
        menu.Items.Add("打开管理工作台",null,delegate{Navigate("admin");});
        menu.Items.Add("本机服务",null,delegate{Navigate("service");});
        var usb=new ToolStripMenuItem("本机 USB 组件");
        usb.DropDownItems.Add("安装或修复共享组件…",null,delegate{PrepareUsb(false);});
        usb.DropDownItems.Add("启用接收主控…",null,delegate{PrepareUsb(true);});
        menu.Items.Add(usb);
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
    bool receiverFailed;
    // Local native UI only. Never expose installation through WebView, MCP or the Hub API.
    static string InstallUsb() {
        string file=Path.Combine(Receiver.Payload,"CloudWorkUsbHelper.exe");
        var package=new JavaScriptSerializer().Deserialize<Dictionary<string,object>>(
            File.ReadAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"package.json")));
        using(var pin=new FileStream(file,FileMode.Open,FileAccess.Read,FileShare.Read)){
            if(Receiver.Fingerprint(file)!=(string)package["usbMaintenanceSha256"])return "USB 组件版本不匹配，请重新安装完整服务端。";
            using(var child=Process.Start(new ProcessStartInfo(file,"--install --app \""+Receiver.Payload+"\""){
                WorkingDirectory=Receiver.Payload,UseShellExecute=false,CreateNoWindow=true
            })) {
                child.WaitForExit();
                switch(child.ExitCode){
                    case 0:return "共享组件已安装。如需接收远端 USB，请在同一菜单启用接收主控。";
                    case 3:return "已取消管理员授权。";
                    case 7:return "USB 组件正在维护，请稍后再试。";
                    default:return "未能安装 USB 组件，请检查驱动和系统状态。错误码："+child.ExitCode;
                }
            }
        }
    }
    string EnableReceiver() {
        int code=Receiver.Run("--receiver-enable");
        receiverFailed=code!=0 && code!=10 && code!=17 && code!=11;
        switch(code){
            case 0:case 10:return "已检测到接收主控。请在管理页的服务器本机 USB/IP 设置中开启接收并检查就绪状态。";
            case 3:return "已取消管理员授权。";
            case 7:return "USB 组件正在维护，请稍后再试。";
            case 11:return "上次安装未完成，请在设备管理器检查 USB 接收主控，不要重复安装。";
            case 17:return "请重启 Windows 后再开启接收。";
            default:return "未能启用接收主控，请检查驱动和设备管理器。";
        }
    }
    async void PrepareUsb(bool receive) {
        if(busy||exiting||holdSetup)return;
        if(!receive&&(hub.Running||!String.IsNullOrEmpty(hub.ActiveId()))) {
            MessageBox.Show(this,"请先归还全部 USB 设备，并停止本机 CloudWork 服务端后再维护共享组件。",Text);return;
        }
        if(!Confirm(receive?"请先安装共享组件。是否为这台电脑启用 Windows USB 接收主控？此操作不会打开远程接收权限。":
            "服务端和客户端共用此组件。请先断开本机客户端并确认没有 USB 流转。是否安装或修复系统服务和共享驱动？"))return;
        busy=true;Report();
        string result;
        try{result=await Task.Run(()=>receive?EnableReceiver():InstallUsb());}
        catch(Exception){result="无法准备本机 USB 组件，请确认安装包完整并检查系统授权。";}
        finally{busy=false;if(!IsDisposed&&!exiting)Report();}
        if(!IsDisposed&&!exiting)MessageBox.Show(this,result,Text);
    }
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
        SetParent(child,parent);childFrame=new ChildFrame(this,child);
        Arrange();FlutterDesktopViewControllerForceRedraw(controller);
    }
    public void ExitForSetup() {
        // The installer already owns the hub manager mutex. Do not interrupt
        // an operation or dispose a modal workflow. The installer times out safely.
        if(exiting||busy||holdSetup||webModal||!Enabled)return;
        exiting=true;timer.Stop();Close();Application.ExitThread();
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
        bool zoom=WindowState==FormWindowState.Maximized;
        if(ready&&zoom!=wasMaximized){wasMaximized=zoom;Emit(new {@event="frame",maximized=zoom});}
        if(WindowState==FormWindowState.Minimized && Visible && notify!=null)Hide();
        Arrange();
    }
    protected override void OnVisibleChanged(EventArgs e) {
        base.OnVisibleChanged(e);Arrange();
        if(ready&&!exiting)Emit(new { @event="visibility", visible=Visible });
    }
    [DllImport("user32")] static extern bool ReleaseCapture();
    [DllImport("user32")] static extern short GetKeyState(int key);
    [DllImport("user32")] static extern bool IsZoomed(IntPtr hwnd);
    [DllImport("user32")] static extern IntPtr SendMessage(IntPtr hwnd,uint msg,IntPtr w,IntPtr l);
    [DllImport("dwmapi")] static extern int DwmSetWindowAttribute(IntPtr hwnd,int attr,ref int value,int size);
    protected override CreateParams CreateParams {
        get {
            var p=base.CreateParams;
            // Native resize, Win+arrows and Snap; Flutter paints the full client area.
            p.Style=(p.Style&0x7fffffff)|0x00cf0000; // WS_OVERLAPPEDWINDOW, not WS_POPUP
            return p;
        }
    }
    // The Flutter child covers all pixels. Delegate only the native frame hit areas
    // to its same-thread parent; normal pointer input remains with Flutter.
    const int WmHitTest=0x84, HitMaxButton=9;
    sealed class ChildFrame : NativeWindow {
        readonly ServerWindow owner;
        public ChildFrame(ServerWindow form,IntPtr hwnd){owner=form;AssignHandle(hwnd);}
        protected override void WndProc(ref Message m){
            if(m.Msg==WmHitTest && owner.FrameHit(m.LParam)!=0){m.Result=new IntPtr(-1);return;} // HTTRANSPARENT
            base.WndProc(ref m);
        }
    }
    ChildFrame childFrame;
    static double ScaleFor(IntPtr hwnd){return Math.Max(96u,GetDpiForWindow(hwnd))/96.0;}
    int FrameHit(IntPtr packed){
        int pos=unchecked((int)packed.ToInt64());
        var p=PointToClient(new Point(unchecked((short)pos),pos>>16));
        var size=ClientSize;if(!ClientRectangle.Contains(p))return 0;
        double scale=ScaleFor(Handle);
        if(WindowState==FormWindowState.Normal){
            int edge=(int)Math.Ceiling(6*scale);
            bool left=p.X<edge,right=p.X>=size.Width-edge;
            if(p.Y<edge)return left?13:right?14:12; // HTTOPLEFT / HTTOPRIGHT / HTTOP
            if(p.Y>=size.Height-edge)return left?16:right?17:15;
            if(left||right)return left?10:11;
        }
        // Button centres align with the page header, inside the resize border.
        double inset=(size.Width-p.X)/scale,y=p.Y/scale;
        double center=HeaderHeight/2+(browser!=null&&browser.Visible&&WindowState==FormWindowState.Normal?6:0);
        return inset>46 && inset<=78 && Math.Abs(y-center)<16 ? HitMaxButton : 0;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct MinMaxInfo { public Point reserved,maxSize,maxPosition,minTrack,maxTrack; }
    [StructLayout(LayoutKind.Sequential)]
    struct Rect { public int left,top,right,bottom; }
    static Size MinSize(double scale){return new Size((int)Math.Ceiling(760*scale),(int)Math.Ceiling(500*scale));}
    static Rectangle Fit(Rectangle bounds,Rectangle work,double scale){
        var min=MinSize(scale);
        int w=Math.Min(work.Width,Math.Max(min.Width,bounds.Width));
        int h=Math.Min(work.Height,Math.Max(min.Height,bounds.Height));
        return new Rectangle(Math.Max(work.X,Math.Min(bounds.X,work.Right-w)),
            Math.Max(work.Y,Math.Min(bounds.Y,work.Bottom-h)),w,h);
    }
    public void DragHeader(){
        // Only enter the native move loop while the primary button is held.
        if(!Visible||GetKeyState(1)>=0)return;
        var pos=Cursor.Position;ReleaseCapture();
        SendMessage(Handle,0xA1,new IntPtr(2),new IntPtr((pos.Y<<16)|(pos.X&65535))); // WM_NCLBUTTONDOWN / HTCAPTION
    }
    // WM_NCCALCSIZE removes native chrome. During WM_WINDOWPOSCHANGED WinForms
    // can add it back to an already restored rectangle. Ignore only that exact echo.
    bool applyingPosition;
    protected override void SetBoundsCore(int x,int y,int width,int height,BoundsSpecified specified){
        if(applyingPosition && WindowState==FormWindowState.Normal && x==Left && y==Top &&
           new Size(width,height)==SizeFromClientSize(Size))return;
        base.SetBoundsCore(x,y,width,height,specified);
    }
    protected override void WndProc(ref Message m){
        switch(m.Msg){
            case 0x83: // WM_NCCALCSIZE: no system caption or frame in the client area.
                // Windows may expand a maximized WS_THICKFRAME beyond the monitor
                // by the invisible resize borders. Keep the whole caption on screen.
                if(IsZoomed(m.HWnd)){
                    var outer=(Rect)Marshal.PtrToStructure(m.LParam,typeof(Rect));
                    var workArea=Screen.FromHandle(m.HWnd).WorkingArea;
                    outer.left=Math.Max(outer.left,workArea.Left);
                    outer.top=Math.Max(outer.top,workArea.Top);
                    outer.right=Math.Min(outer.right,workArea.Right);
                    outer.bottom=Math.Min(outer.bottom,workArea.Bottom);
                    if(outer.right>outer.left && outer.bottom>outer.top)
                        Marshal.StructureToPtr(outer,m.LParam,false);
                }
                m.Result=IntPtr.Zero;return;
            case WmHitTest:
                int hit=FrameHit(m.LParam);
                m.Result=new IntPtr(hit==0?1:hit);return; // HTCLIENT or native resize / maximize
            case 0x24: // WM_GETMINMAXINFO: maximize on this monitor, excluding its taskbar.
                base.WndProc(ref m);
                var info=(MinMaxInfo)Marshal.PtrToStructure(m.LParam,typeof(MinMaxInfo));
                var screen=Screen.FromHandle(m.HWnd);var area=screen.WorkingArea;
                info.maxPosition=new Point(area.X-screen.Bounds.X,area.Y-screen.Bounds.Y);
                info.maxSize=new Point(area.Width,area.Height);
                var min=MinSize(ScaleFor(m.HWnd));
                info.minTrack=new Point(Math.Min(min.Width,area.Width),Math.Min(min.Height,area.Height));
                Marshal.StructureToPtr(info,m.LParam,false);return;
            case 0x2e0: // WM_DPICHANGED: Windows suggests a rectangle in physical pixels.
                if(WindowState==FormWindowState.Normal){
                    var rect=(Rect)Marshal.PtrToStructure(m.LParam,typeof(Rect));
                    var next=Rectangle.FromLTRB(rect.left,rect.top,rect.right,rect.bottom);
                    Bounds=Fit(next,Screen.FromRectangle(next).WorkingArea,(m.WParam.ToInt64()&0xffff)/96.0);
                    Arrange();return;
                }
                break;
            case 0x7e: // WM_DISPLAYCHANGE
            case 0x1a: // WM_SETTINGCHANGE / SPI_SETWORKAREA
                if((m.Msg==0x7e||m.WParam.ToInt64()==47) && IsHandleCreated && WindowState==FormWindowState.Normal)
                    Bounds=Fit(Bounds,Screen.FromRectangle(Bounds).WorkingArea,ScaleFor(m.HWnd));
                break;
        }
        IntPtr result;
        if(controller!=IntPtr.Zero&&FlutterDesktopViewControllerHandleTopLevelWindowProc(controller,m.HWnd,(uint)m.Msg,m.WParam,m.LParam,out result)!=0){m.Result=result;return;}
        if(m.Msg!=0x47){base.WndProc(ref m);return;}
        bool wasApplying=applyingPosition;applyingPosition=true;
        try{base.WndProc(ref m);}finally{applyingPosition=wasApplying;}
    }
    // WebView owns the full page. Cut out only the part of its sticky header
    // occupied by the real Flutter controls. This keeps Win32 hit testing and
    // privilege boundaries intact; the page cannot invoke a window action.
    const int HeaderHeight=60, WideTools=300, CompactTools=192, CompactWidth=900;
    Rectangle lastDock; Size lastPageSize;
    void DockControls(double scale) {
        var size=browser.ClientSize;
        int width=(int)Math.Ceiling((ClientSize.Width < CompactWidth*scale ? CompactTools : WideTools)*scale);
        int height=(int)Math.Round((HeaderHeight-2)*scale);
        var dock=webModal ? Rectangle.Empty : new Rectangle(Math.Max(0,size.Width-width),0,width,height);
        if(size==lastPageSize && dock==lastDock)return;
        var clip=new Region(new Rectangle(Point.Empty,size));
        if(!dock.IsEmpty)clip.Exclude(dock);
        browser.Region=clip;
        lastDock=dock;lastPageSize=size;
    }
    void Arrange() {
        bool active=Visible&&WindowState!=FormWindowState.Minimized;
        if(child!=IntPtr.Zero && active && lastFlutterSize!=ClientSize){
            lastFlutterSize=ClientSize;MoveWindow(child,0,0,ClientSize.Width,ClientSize.Height,true);
        }
        if(browser==null||browser.IsDisposed)return;
        bool visible=active&&showWeb&&webReady&&hub.Running;
        if(!visible){browser.Visible=false;return;}
        double scale=ScaleFor(Handle);
        int edge=WindowState==FormWindowState.Maximized?0:(int)Math.Ceiling(6*scale);
        var bounds=new Rectangle(edge,edge,Math.Max(1,ClientSize.Width-2*edge),Math.Max(1,ClientSize.Height-2*edge));
        if(browser.Bounds!=bounds)browser.Bounds=bounds;
        DockControls(scale);
        if(!browser.Visible){
            browser.Visible=true;
            SetWindowPos(browser.Handle,IntPtr.Zero,0,0,0,0,0x13);
            if(ContainsFocus)browser.Focus();
        }
    }
    void ResetWeb() {
        var old=browser;browser=null;webReady=false;webError="";
        workspaceReady=pageLoaded=webModal=false;
        lastPageSize=Size.Empty;lastDock=Rectangle.Empty;
        if(old!=null){Controls.Remove(old);old.Dispose();}
    }
    void WebFailure(WebView2 view) {
        if(browser!=view||IsDisposed)return;
        webReady=false;webError="内嵌管理页未能打开。请检查 Edge WebView2 运行时，或使用浏览器。";
        Arrange();Report();
    }
    Size lastFlutterSize;
    bool workspaceReady, pageLoaded, webModal;
    bool? wasMaximized;
    string currentTheme="light";
    // The web document only reports its theme and whether a dialog is open.
    // The privileged Flutter command channel is never exposed to web content.
    static string TextResource(string name) {
        using(var reader=new StreamReader(typeof(ServerWindow).Assembly.GetManifestResourceStream(name),Encoding.UTF8))return reader.ReadToEnd();
    }
    void WebState(WebView2 view,Uri link,CoreWebView2WebMessageReceivedEventArgs ev) {
        if(view!=browser || IsDisposed || !hub.Running)return;
        try {
            var src=new Uri(ev.Source);
            if(src.Scheme!=link.Scheme||src.Host!=link.Host||src.Port!=link.Port||src.AbsolutePath!="/"||src.UserInfo.Length!=0)return;
            var content=ev.WebMessageAsJson;
            if(content.Length>256)return;
            var packet=json.Deserialize<Dictionary<string,object>>(content);
            var type=packet["type"] as string;
            if(type=="help") {
                if(Visible&&showWeb&&!webModal){SetFocus(child);Emit(new {@event=type});}
                return;
            }
            if(type!="workspace")return;
            var theme=packet["theme"] as string;
            if(theme!="dark" && theme!="light")return;
            webModal=(bool)packet["modal"];workspaceReady=true;
            Emit(new {@event="workspace",modal=webModal,theme});
            FinishLoading(); Arrange();
        } catch(Exception) { /* Discard malformed data; never invoke a manager action here. */ }
    }
    void FinishLoading() {
        if(!pageLoaded||!workspaceReady||webReady)return;
        webReady=true;webError="";Report();
    }
    void WebCommand(string command) {
        if(!webReady||browser==null)return;
        try { browser.CoreWebView2.PostWebMessageAsJson(json.Serialize(new {command,theme=currentTheme})); }
        catch(InvalidOperationException){ WebFailure(browser); }
    }
    async void WatchNavigation(WebView2 view) {
        await Task.Delay(6000);
        if(view==browser&&!IsDisposed&&!webReady)WebFailure(view);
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
            view.DefaultBackgroundColor=currentTheme=="dark"?Color.FromArgb(32,33,35):Color.White;
            core.Settings.AreDevToolsEnabled=false;core.Settings.AreDefaultContextMenusEnabled=false;
            core.Settings.IsWebMessageEnabled=true;core.Settings.AreHostObjectsAllowed=false;
            core.Settings.AreBrowserAcceleratorKeysEnabled=false;
            core.Settings.IsZoomControlEnabled=false;
            // Chromium routes CSS app-region through Windows (move, double-click, Snap).
            core.Settings.IsNonClientRegionSupportEnabled=true;
            core.WebMessageReceived+=(s,e)=>WebState(view,link,e);
            var frame=new {height=HeaderHeight,wide=WideTools,compact=CompactTools,breakpoint=CompactWidth};
            var resource="(function(initialTheme,frame){\n"+TextResource("desktop.js")+"\n})("+json.Serialize(currentTheme)+","+json.Serialize(frame)+");";
            await core.AddScriptToExecuteOnDocumentCreatedAsync(resource);
            if(view!=browser||IsDisposed)return;
            core.Settings.IsPasswordAutosaveEnabled=false;core.Settings.IsGeneralAutofillEnabled=false;
            core.Settings.IsStatusBarEnabled=false;
            core.NewWindowRequested+=(s,e)=>{e.Handled=true;};
            core.PermissionRequested+=(s,e)=>{e.State=CoreWebView2PermissionState.Deny;};
            core.NavigationStarting+=(s,e)=>{
                if(view!=browser){e.Cancel=true;return;}
                Uri dest;
                if(!Uri.TryCreate(e.Uri,UriKind.Absolute,out dest)||dest.Scheme!="http"||dest.Host!="127.0.0.1"||dest.Port!=link.Port||dest.AbsolutePath!="/"||dest.UserInfo!="")e.Cancel=true;
            };
            core.NavigationCompleted+=(s,e)=>{
                if(browser!=view||IsDisposed)return;
                if(!e.IsSuccess){WebFailure(view);return;}
                pageLoaded=true;FinishLoading();Arrange();
                if(!webReady)WatchNavigation(view);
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
            usbIssue=Receiver.ServiceIssue(),receiverFailed,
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
                    ready=true;Report();Emit(new { @event="visibility",visible=Visible });
                    Emit(new { @event="frame", maximized=WindowState==FormWindowState.Maximized,
                        theme=Registry.GetValue(@"HKEY_CURRENT_USER\"+Preferences,"Theme","") as string });
                    if(pendingPage!=null){Navigate(pendingPage);pendingPage=null;}return;
                case "setupGuard":holdSetup=(bool)msg["hold"];return;
                case "view":
                    showWeb=(bool)msg["visible"];
                    if(!showWeb)SetFocus(child);
                    Arrange();OpenWeb();return;
                case "drag":DragHeader();return;
                case "maximize":WindowState=WindowState==FormWindowState.Maximized?FormWindowState.Normal:FormWindowState.Maximized;return;
                case "minimize":WindowState=FormWindowState.Minimized;return;
                case "hide":Hide();return;
                case "layout":
                    var next=(msg["theme"] as string)=="dark"?"dark":"light";
                    if(next!=currentTheme){
                        currentTheme=next;BackColor=next=="dark"?Color.FromArgb(32,33,35):Color.White;
                        if(browser!=null)browser.DefaultBackgroundColor=BackColor;
                        WebCommand("theme");
                    }
                    Arrange();return;
                case "rememberTheme":
                    using(var key=Registry.CurrentUser.CreateSubKey(Preferences))key.SetValue("Theme",(bool)msg["dark"]?"dark":"light");return;
                case "refreshWeb":WebCommand("refresh");return;
                case "retryWeb":ResetWeb();OpenWeb();Report();return;
                case "guideDone":
                    guideDone=true;using(var key=Registry.CurrentUser.CreateSubKey(Preferences))key.SetValue("Tutorial1",1);Report();return;
            }
            if(busy)return;
            switch(op) {
                case "retryUsb":if(!showWeb&&Visible)PrepareUsb(false);return;
                case "retryReceiver":if(!showWeb&&Visible&&receiverFailed)PrepareUsb(true);return;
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
                if(childFrame!=null)childFrame.ReleaseHandle();
                ready=false;var old=controller;controller=child=IntPtr.Zero;
                FlutterDesktopMessengerSetCallback(messenger,Channel,null,IntPtr.Zero);FlutterDesktopViewControllerDestroy(old);
            }
        }
        base.Dispose(disposing);
    }
}
