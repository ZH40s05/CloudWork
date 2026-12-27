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
    // The preflight executable also runs outside the install directory. Never infer
    // which tray to stop from its path or a caller-controlled runtime option.
#if CLOUDWORK_DEV
    internal const string Product="CloudWorkDev", Title="CloudWork Dev";
    const string WorkerChannel=" --dev";
#else
    internal const string Product="CloudWork", Title="CloudWork";
    const string WorkerChannel="";
#endif
    const string EventPrefix=@"Local\"+Product+".", ExeName=Product+".exe";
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
    readonly ToolStripMenuItem desktopMenu = new ToolStripMenuItem("桌面控制");
    bool previewWatching;
    bool usbCleanupNotified;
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

    const string GuardName=EventPrefix+"Guard";
    const string ExtractName=EventPrefix+"Extract";
    const string OnlineEvent=EventPrefix+"UpgradeOnline.";
    const string AcceptedEvent=EventPrefix+"UpgradeAccepted.";
    static readonly string LocalData=Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
    static readonly string InstallRoot=Path.Combine(LocalData,"Programs",Product);
    static bool Locked(string name){
        Mutex other;
        if(!Mutex.TryOpenExisting(name,out other))return false;
        other.Dispose();return true;
    }
    string updateId;
    // An unconfirmed upgrade candidate must still be able to exit on readiness timeout.
    void UpgradeExit(){
        if(exiting || temporary || paused || cancelRequested || usbBusy)return;
        if(upgradeBusy)return;
        if(mode!="online" && mode!="offline" && String.IsNullOrEmpty(updateId))return;
        if(mode=="online"){
            try{using(var online=EventWaitHandle.OpenExisting(OnlineEvent+Process.GetCurrentProcess().Id))online.Set();}
            catch(WaitHandleCannotBeOpenedException){}
        }
        // A user exit racing the request must not count as an accepted offline stop.
        try{using(var accepted=EventWaitHandle.OpenExisting(AcceptedEvent+Process.GetCurrentProcess().Id))accepted.Set();}
        catch(WaitHandleCannotBeOpenedException){}
        ExitThread();
    }
    static bool ReconnectEnabled(string target){
        using(var key=Registry.CurrentUser.OpenSubKey(RunKey)){
            string run=key==null?null:key.GetValue(Product) as string;
            return String.Equals(run,"\""+target+"\" --connect-cua",StringComparison.OrdinalIgnoreCase);
        }
    }
    static bool OriginalTray(string target,string original){
        return Plain(Path.GetDirectoryName(InstallRoot)) && Plain(InstallRoot) && Plain(target) &&
            !Locked(EventPrefix+"Tray") && Fingerprint(target)==original;
    }
    // NSIS extracts this executable into its own temporary directory. A second,
    // read-only invocation checks the original identity while Extract is still held.
    static string Receipt {get{return Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"prepare.receipt");}}
    static int VerifyPrevious(string mode){
        try{
            if((mode!="10" && mode!="11") || !Locked(ExtractName) || Locked(GuardName) || !Plain(Receipt))return 1;
            string target=Path.Combine(InstallRoot,ExeName);
            string[] proof=File.ReadAllLines(Receipt);
            if(proof.Length!=2 || proof[0]!=mode || !OriginalTray(target,proof[1]))return 1;
            return mode=="11" && !ReconnectEnabled(target)?1:0;
        }catch{return 1;}
    }
    // Installer ABI: 0 absent, 10/11 stopped (offline/online), 20/21 stopped but
    // files still busy (restore only; never publish); 1 busy or ambiguous.
    static int PrepareUpgrade(bool installer){
        string target=Path.Combine(InstallRoot,ExeName);
        string original=null;
        int mode=0;
        try {
            int session=Process.GetCurrentProcess().SessionId;
            if(session==0 || (installer && !Locked(ExtractName)))return 1;
            foreach(var p in Process.GetProcessesByName(Product))using(p){
                try {
                    if(p.SessionId!=session || !String.Equals(p.MainModule.FileName,target,StringComparison.OrdinalIgnoreCase))continue;
                    if(mode!=0)return 1;
                    if(!Plain(Path.GetDirectoryName(InstallRoot)) || !Plain(InstallRoot) || !Plain(target))return 1;
                    original=Fingerprint(target);
                    // Independent self-test / maintenance programs never need the tray to exit.
                    foreach(string name in new[]{"CloudWorkProbe.exe","CloudWorkUsbHelper.exe"}){
                        string path=Path.Combine(InstallRoot,name);
                        if(File.Exists(path))using(File.Open(path,FileMode.Open,FileAccess.ReadWrite,FileShare.None)){}
                    }
                    // Legacy trays without an exit event require manual exit. Never kill by name.
                    using(var accepted=new EventWaitHandle(false,EventResetMode.ManualReset,AcceptedEvent+p.Id))
                    using(var online=new EventWaitHandle(false,EventResetMode.ManualReset,OnlineEvent+p.Id))
                    using(var quit=EventWaitHandle.OpenExisting(EventPrefix+"Upgrade."+p.Id)){
                        accepted.Reset();online.Reset();quit.Set();
                        if(!p.WaitForExit(6000))return 1;
                        bool wasOnline=online.WaitOne(0);
                        if(!wasOnline && !accepted.WaitOne(0))continue;
                        mode=wasOnline && ReconnectEnabled(target)?11:10;
                    }
                }catch(InvalidOperationException){if(!p.HasExited)throw;}
            }
            if(mode!=0 && installer){
                using(var stream=new FileStream(Receipt,FileMode.CreateNew,FileAccess.Write,FileShare.None))
                using(var writer=new StreamWriter(stream)){writer.WriteLine(mode);writer.WriteLine(original);}
            }
            if(RuntimeFree())return mode;
            return mode==10 || mode==11?mode+10:1;
        }catch(Exception){return 1;}
    }
    static bool RuntimeFree(){
        var files=new[]{ExeName,"node.exe","CloudWorkProbe.exe","CloudWorkCapture.exe","CloudWorkUsbHelper.exe",
            "flutter_windows.dll",@"data\app.so",@"driver\cua-driver.exe",@"driver\cua-driver-uia.exe"};
        for(int attempt=0;attempt<100;attempt++){
            try {
                foreach(string file in files){
                    var path=Path.Combine(InstallRoot,file);
                    if(File.Exists(path))using(File.Open(path,FileMode.Open,FileAccess.ReadWrite,FileShare.None)){}
                }
                return true;
            }catch(IOException){Thread.Sleep(100);}
            catch(UnauthorizedAccessException){return false;}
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
        string root=InstallRoot, exe=Path.Combine(root,ExeName);
        var staging=new DirectoryInfo(AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar));
        string dir=staging.FullName,setup=Path.Combine(dir,"setup.exe");
        string data=Path.Combine(LocalData,Product), updates=Path.Combine(data,"data","updates");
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
        const string entry=@"Software\Microsoft\Windows\CurrentVersion\Uninstall\"+Product;
        using(var key=Registry.CurrentUser.OpenSubKey(entry)) {
            string version=key==null?null:key.GetValue("DisplayVersion") as string;
            if(String.IsNullOrEmpty(version))return 1;
            using(var hash=System.Security.Cryptography.SHA256.Create())
            using(var input=File.OpenRead(setup)){
                if(BitConverter.ToString(hash.ComputeHash(input)).Replace("-","").ToLowerInvariant()!=digest)return 1;
                int mode=PrepareUpgrade(false);
                bool blocked=mode==20 || mode==21;
                if(blocked)mode-=10;
                if(mode!=10 && mode!=11)return 1;
                string args=mode==11?"--connect-cua":"--tray";
                bool moved=false;
                try {
                    if(blocked)throw new IOException(); // Fall through to verified in-place restart.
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
                    string id=EventPrefix+"Ready."+Guid.NewGuid().ToString("N");
                    using(var ready=new EventWaitHandle(false,EventResetMode.AutoReset,id)){
                        var start=new ProcessStartInfo(exe,args){UseShellExecute=false,WorkingDirectory=root};
                        start.EnvironmentVariables["CW_UPDATE_READY"]=id;
                        using(var child=Process.Start(start)){
                            if(!ready.WaitOne(45000) || child.WaitForExit(3000)){
                                // Only ask our own candidate to stop. Do not stop a replacement by path.
                                if(!child.HasExited){
                                    using(var quit=EventWaitHandle.OpenExisting(EventPrefix+"Upgrade."+child.Id))quit.Set();
                                    if(!child.WaitForExit(6000))return 1;
                                }
                                throw new IOException();
                            }
                        }
                    }
                } catch {
                    if(Locked(ExtractName) || Locked(EventPrefix+"Tray"))return 1;
                    if(moved){
                        string saved=Path.Combine(backup,ExeName);
                        if(!Plain(backup) || !Plain(saved) || Fingerprint(saved)!=original)return 1;
                        if(Directory.Exists(root)){
                            if(!Plain(root) || !RuntimeFree())return 1;
                            Directory.Move(root,backup+"-failed");
                        }
                        Directory.Move(backup,root);
                        using(var restore=Registry.CurrentUser.CreateSubKey(entry))restore.SetValue("DisplayVersion",version);
                    }
                    if(!OriginalTray(exe,original) || (mode==11 && !ReconnectEnabled(exe)))return 1;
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
    // Only a local receive opt-in can request this fixed, one-shot administrator operation.
    static class Receiver {
        const string Hardware=@"ROOT\USBIP_WIN2\UDE";
        const string Marker=@"SOFTWARE\CloudWork\Receiver";
        static Guid usb=new Guid("36fc9e60-c465-11cf-8056-444553540000");
        [StructLayout(LayoutKind.Sequential)] struct Device { public int size; public Guid type; public uint dev; public IntPtr reserved; }
        [DllImport("setupapi.dll",SetLastError=true)] static extern IntPtr SetupDiCreateDeviceInfoList(ref Guid type,IntPtr owner);
        [DllImport("setupapi.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool SetupDiCreateDeviceInfoW(IntPtr set,string name,ref Guid type,string desc,IntPtr owner,uint flags,ref Device dev);
        [DllImport("setupapi.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool SetupDiSetDeviceRegistryPropertyW(IntPtr set,ref Device dev,uint prop,byte[] value,int size);
        [DllImport("setupapi.dll",SetLastError=true)] static extern bool SetupDiCallClassInstaller(uint operation,IntPtr set,ref Device dev);
        [DllImport("setupapi.dll")] static extern bool SetupDiDestroyDeviceInfoList(IntPtr set);
        [DllImport("setupapi.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool SetupCopyOEMInfW(string inf,string dir,uint type,uint flags,StringBuilder dest,int count,out int size,out IntPtr part);
        [DllImport("newdev.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool UpdateDriverForPlugAndPlayDevicesW(IntPtr owner,string id,string inf,uint flags,out bool reboot);
        static readonly string[] files={"usbip2_ude.inf","usbip2_ude.cat","usbip2_ude.sys"};
        static readonly string[] hashes={"1ae9e8dc497929de1a6be1291ae1dca6a19e7fd6c0351e8c266f65dd91f15073","84dd6cc5985857adf1514a9ee202210ff3ee1384c9be40fd49d6810e23e25f3a","abd4fc43dce40e027e4acc884cbfe92433e026206f6565c5ee5284a39441169a"};
        static bool Verified(string dir){
            if(!Plain(dir))return false;
            for(int i=0;i<files.Length;i++){
                string path=Path.Combine(dir,files[i]);
                if(!File.Exists(path)||!Plain(path)||Fingerprint(path)!=hashes[i])return false;
            }
            return true;
        }
        static string Stored(){
            foreach(string dir in Directory.GetDirectories(Path.Combine(Environment.SystemDirectory,@"DriverStore\FileRepository"),"usbip2_ude.inf_amd64_*"))
                if(Verified(dir))return Path.Combine(dir,files[0]);
            return null;
        }
        static string Stage(){
            string inf=Stored();if(inf!=null)return inf;
            // Never install from a user-writable directory. Verify the private copy before staging.
            string source=Path.Combine(AppDomain.CurrentDomain.BaseDirectory,@"usbip\Drivers");
            if(!Verified(source))return null;
            string temp=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),"CloudWork-UDE-"+Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(temp);
            try{
                foreach(string file in files)File.Copy(Path.Combine(source,file),Path.Combine(temp,file));
                if(!Verified(temp))return null;
                int size;IntPtr part;var result=new StringBuilder(1024);
                if(!SetupCopyOEMInfW(Path.Combine(temp,files[0]),temp,1,0,result,result.Capacity,out size,out part))return null;
                return Stored();
            }finally{foreach(string file in files)File.Delete(Path.Combine(temp,file));Directory.Delete(temp);}
        }
        static bool Existing(){
            using(var root=Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Enum\ROOT\USB")){
                if(root==null)return false;
                foreach(string name in root.GetSubKeyNames())using(var dev=root.OpenSubKey(name)){
                    if(dev==null)return true;
                    foreach(var id in dev.GetValue("HardwareID") as string[]??new string[0])
                        if(String.Equals(id,Hardware,StringComparison.OrdinalIgnoreCase))return true;
                }
            }
            return false;
        }
        static int Bind(){
            using(var mutex=new Mutex(false,@"Global\CloudWorkUsbHelper.Install")){
                if(!mutex.WaitOne(0))return 7;
                try{
                    if(Existing())return 10;
                    using(var state=Registry.LocalMachine.CreateSubKey(Marker)){
                        if(state.GetValue("Pending")!=null)return 11;
                        string inf=Stage();if(inf==null)return 12;
                        IntPtr set=SetupDiCreateDeviceInfoList(ref usb,IntPtr.Zero);
                        if(set==new IntPtr(-1))return 13;
                        try{
                            var dev=new Device{size=Marshal.SizeOf(typeof(Device))};
                            byte[] data=Encoding.Unicode.GetBytes(Hardware+"\0\0");
                            if(!SetupDiCreateDeviceInfoW(set,"USB",ref usb,null,IntPtr.Zero,1,ref dev)||
                                !SetupDiSetDeviceRegistryPropertyW(set,ref dev,1,data,data.Length))return 14;
                            // Persist before registering. Never repeat a failed or interrupted kernel transition.
                            state.SetValue("Pending",DateTime.UtcNow.ToString("o"));state.Flush();
                            if(!SetupDiCallClassInstaller(0x19,set,ref dev))return 15;
                            bool reboot;
                            if(!UpdateDriverForPlugAndPlayDevicesW(IntPtr.Zero,Hardware,inf,4,out reboot))return 16;
                            state.DeleteValue("Pending");return reboot?17:0;
                        }finally{SetupDiDestroyDeviceInfoList(set);}
                    }
                }finally{mutex.ReleaseMutex();}
            }
        }
        public static int Run(string mode){
            try{
                if(mode=="--receiver-check")return Existing()?10:Stored()==null?12:0;
                if(mode=="--receiver-admin"){
                    var user=new System.Security.Principal.WindowsPrincipal(System.Security.Principal.WindowsIdentity.GetCurrent());
                    return user.IsInRole(System.Security.Principal.WindowsBuiltInRole.Administrator)?Bind():5;
                }
                if(Existing())return 10;
                using(var state=Registry.LocalMachine.OpenSubKey(Marker))if(state!=null&&state.GetValue("Pending")!=null)return 11;
                using(var elevated=Process.Start(new ProcessStartInfo(Application.ExecutablePath,"--receiver-admin"){
                    WorkingDirectory=Environment.SystemDirectory,UseShellExecute=true,Verb="runas"})) { elevated.WaitForExit();return elevated.ExitCode; }
            }catch(System.ComponentModel.Win32Exception e){return e.NativeErrorCode==1223?3:1;}catch{return 1;}
        }
    }
    [STAThread] static void Main() {
        var args=Environment.GetCommandLineArgs();
#if CLOUDWORK_DEV
        if(args.Length>1&&(args[1]=="--guard-update"||args[1].StartsWith("--receiver-",StringComparison.Ordinal))){
            Environment.ExitCode=1;return;
        }
#endif
        if(args.Length==2&&(args[1]=="--receiver-check"||args[1]=="--receiver-admin"||args[1]=="--receiver-enable")){Environment.ExitCode=Receiver.Run(args[1]);return;}
        if(args.Length==2 && args[1]=="--prepare-upgrade"){Environment.ExitCode=PrepareUpgrade(true);return;}
        if(args.Length==3 && args[1]=="--verify-previous"){Environment.ExitCode=VerifyPrevious(args[2]);return;}
        if(args.Length==3 && args[1]=="--guard-update"){try{Environment.ExitCode=GuardUpdate(args[2]);}catch{Environment.ExitCode=1;}return;}
        // Do not let a shortcut or recovery launch re-lock files during extraction.
        if(Locked(ExtractName))return;
        if(Locked(GuardName) && String.IsNullOrEmpty(Environment.GetEnvironmentVariable("CW_UPDATE_READY")) &&
           Environment.GetEnvironmentVariable("CW_ROLLED_BACK")!="1")return;
        // Layered surfaces and Screen.Bounds must refer to physical pixels on mixed-DPI desktops.
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch(EntryPointNotFoundException) {}
        bool first;
        using (var signal=new EventWaitHandle(false,EventResetMode.AutoReset,EventPrefix+"ShowPanel"))
        using (var mutex = new Mutex(true, EventPrefix+"Tray", out first)) {
            if (!first) { signal.Set(); return; }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            try {
                var tray=new Tray();
                tray.activation=ThreadPool.RegisterWaitForSingleObject(signal,(s,t)=>tray.Post(tray.Panel),null,Timeout.Infinite,false);
                using(var quit=new EventWaitHandle(false,EventResetMode.AutoReset,EventPrefix+"Upgrade."+Process.GetCurrentProcess().Id)){
                    var watcher=ThreadPool.RegisterWaitForSingleObject(quit,(s,t)=>tray.Post(tray.UpgradeExit),null,Timeout.Infinite,false);
                    try{Application.Run(tray);}finally{watcher.Unregister(null);}
                }
            }
            catch (Exception e) { MessageBox.Show(e.Message,Title); }
        }
    }

    static Icon CloudIcon(Color color) {
        using (var bmp = new Bitmap(32,32)) using (var g = Graphics.FromImage(bmp))
        using (var brush = new SolidBrush(color)) using (var pen = new Pen(Color.White,2.5f)) {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            using(var tile=new GraphicsPath()){
                tile.AddArc(0,0,16,16,180,90);tile.AddArc(16,0,16,16,270,90);
                tile.AddArc(16,16,16,16,0,90);tile.AddArc(0,16,16,16,90,90);
                tile.CloseFigure();g.FillPath(brush,tile);
            }
            pen.StartCap=pen.EndCap=LineCap.Round;pen.LineJoin=LineJoin.Round;
            using(var cloud=new GraphicsPath()){
                cloud.AddBezier(11,23,3,23,3,13,10,13);
                cloud.AddBezier(10,13,11,5,22,5,23,14);
                cloud.AddBezier(23,14,29,15,28,23,21,23);
                g.DrawPath(pen,cloud);
            }
            g.DrawLine(pen,16,15,16,25);
            g.DrawLines(pen,new[]{new Point(12,19),new Point(16,15),new Point(20,19)});
#if CLOUDWORK_DEV
            // Mark the second tray without losing the connection-status color.
            g.FillEllipse(Brushes.White,20,20,12,12);
            g.FillEllipse(Brushes.DarkViolet,22,22,8,8);
#endif
            var handle = bmp.GetHicon();
            try { using (var i = Icon.FromHandle(handle)) return (Icon)i.Clone(); }
            finally { DestroyIcon(handle); }
        }
    }
    void PaintStatus(string text, Color c) {
        var old = icon.Icon; icon.Icon = CloudIcon(c); if(old!=null) old.Dispose();
        state.Text=text; icon.Text=Title+" · "+text;
    }
    // WinForms keeps the tray message pump alive while this non-modal window is open.
    // A synthetic click, accessibility Invoke or default Enter must never approve.
    [StructLayout(LayoutKind.Sequential)] struct InputSource {public int Device,Origin;}
    [DllImport("user32.dll")] static extern bool GetCurrentInputMessageSource(out InputSource input);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
    static bool LocalPointer(Form form) {
        try {
            InputSource s;
            return GetForegroundWindow()==form.Handle && GetCurrentInputMessageSource(out s) &&
                s.Origin==1 && (s.Device==2 || s.Device==4 || s.Device==8);
        } catch(EntryPointNotFoundException) { return false; }
    }
    Form accessPrompt;
    string promptId;
    void DismissAccess(){
        var old=accessPrompt;accessPrompt=null;promptId=null;
        if(old!=null)old.Close();
    }
    void ShowAccess(Dictionary<string,object> m){
        string id=(string)m["requestId"], label=(string)m["label"];
        int waitMs=Convert.ToInt32(m["waitMs"]);
        if(exiting || mode!="online" || paused || temporary || waitMs<=0 || waitMs>120000 || id==promptId)return;
        DismissAccess();promptId=id;
        var form=accessPrompt=new Form {Text=Title+" · 权限申请",TopMost=true,ShowInTaskbar=true,
            StartPosition=FormStartPosition.CenterScreen,FormBorderStyle=FormBorderStyle.FixedDialog,
            MaximizeBox=false,MinimizeBox=false,BackColor=Color.White,AutoScaleDimensions=new SizeF(96,96),
            AutoScaleMode=AutoScaleMode.Dpi,ClientSize=new Size(474,384),Font=new Font("Microsoft YaHei UI",10)};
        var ink=Color.FromArgb(28,39,60);var muted=Color.FromArgb(83,98,119);
        form.Controls.Add(new Label {Text="AI 申请权限",Bounds=new Rectangle(24,18,285,32),
            Font=new Font(form.Font.FontFamily,15,FontStyle.Bold),ForeColor=ink});
        var remaining=new Label {Bounds=new Rectangle(300,22,150,24),TextAlign=ContentAlignment.MiddleRight,ForeColor=muted};
        form.Controls.Add(remaining);
        form.Controls.Add(new Label {Text="服务器："+(string)m["host"],Bounds=new Rectangle(25,55,423,23),
            UseMnemonic=false,AutoEllipsis=true,ForeColor=muted});
        form.Controls.Add(new Label {Text=label,ForeColor=Color.FromArgb(27,83,181),
            Font=new Font(form.Font.FontFamily,12,FontStyle.Bold),Bounds=new Rectangle(24,90,430,32)});
        form.Controls.Add(new Label {Text="用途（由 AI 填写）",Bounds=new Rectangle(25,129,425,23),ForeColor=muted});
        form.Controls.Add(new TextBox {ReadOnly=true,Multiline=true,TabStop=false,Text=(string)m["reason"],
            BackColor=Color.FromArgb(245,247,250),ForeColor=ink,Bounds=new Rectangle(25,155,424,82),
            ScrollBars=ScrollBars.Vertical,BorderStyle=BorderStyle.FixedSingle});
        var hint=new Label {Text="超时自动拒绝。若同意，该设备的已授权会话都可使用，直到你手动关闭权限。",
            ForeColor=muted,Bounds=new Rectangle(25,248,425,55)};form.Controls.Add(hint);
        var deny=new Button {Text="拒绝",TabIndex=0,Bounds=new Rectangle(25,317,122,43),UseVisualStyleBackColor=true};
        string approve="按住 1 秒后松开 · 开启并保留";
        var allow=new Button {Text=approve,TabStop=false,Bounds=new Rectangle(160,317,289,43),
            BackColor=Color.FromArgb(31,95,220),ForeColor=Color.White,FlatStyle=FlatStyle.Flat};
        allow.FlatAppearance.BorderSize=0;form.Controls.Add(deny);form.Controls.Add(allow);
        var elapsed=Stopwatch.StartNew();var hold=new Stopwatch();bool accepted=false;
        var timer=new System.Windows.Forms.Timer {Interval=120};
        Action tick=delegate {
            int left=(int)Math.Ceiling((waitMs-elapsed.ElapsedMilliseconds)/1000.0);
            if(left<=0){form.Close();return;}
            remaining.Text="等待确认  "+(left/60)+":"+(left%60).ToString("00");
            allow.Text=hold.IsRunning?(hold.ElapsedMilliseconds>=1000?"松开以确认":"请继续按住…"):approve;
        };
        timer.Tick+=delegate{tick();};
        allow.MouseDown+=(s,e)=>{
            hold.Reset();
            if(e.Button==MouseButtons.Left && LocalPointer(form))hold.Start();
        };
        form.Deactivate+=delegate{hold.Reset();};
        allow.MouseLeave+=delegate{hold.Reset();};
        allow.MouseUp+=(s,e)=>{
            accepted=hold.IsRunning && hold.ElapsedMilliseconds>=1000 && elapsed.ElapsedMilliseconds<waitMs &&
                e.Button==MouseButtons.Left && allow.ClientRectangle.Contains(e.Location) && LocalPointer(form);
            hold.Reset();
            if(accepted)form.Close();
            else hint.Text="请使用本机鼠标按住 1 秒后松开。若系统无法核实输入来源，请改在管理页确认。";
        };
        deny.Click+=delegate{form.Close();};form.CancelButton=deny;
        form.FormClosed+=delegate{
            timer.Dispose();
            if(accessPrompt!=form)return;
            accessPrompt=null;promptId=null;
            Send(new {action="accessDecision",requestId=id,allow=accepted});
        };
        form.Shown+=delegate{form.Activate();SetForegroundWindow(form.Handle);deny.Focus();};
        tick();timer.Start();form.Show();
    }
    void Tell(string message) { icon.ShowBalloonTip(5000,Title,message,ToolTipIcon.Info); }
    void Send(object data) {
        if(exiting) return;
        try { pipe.WriteLine(json.Serialize(data)); }
        catch(IOException) { var lost=worker;Post(()=>WorkerLost(lost)); }
    }
    void Unattended(bool enabled) {
        try {
            using (var key=Registry.CurrentUser.CreateSubKey(RunKey)) {
                if(!enabled) key.DeleteValue(Product,false);
                else key.SetValue(Product, "\""+Application.ExecutablePath+"\" --connect-cua");
                unattended=enabled;
            }
        } catch(Exception e) { MessageBox.Show(e.Message,Title); }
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
    void AddMode(string value,string label){
        var choice=new ToolStripMenuItem(label){Tag=value};
        // No CheckOnClick: the worker confirms the active mode in its next status.
        choice.Click+=delegate{
            if(desktopMenu.Enabled && !choice.Checked)Send(new {action="permissions",key="mode",value=value});
        };
        desktopMenu.DropDownItems.Add(choice);
    }
    string SyncMode(Dictionary<string,object> m,bool trusted){
        desktopMenu.Enabled=trusted && !cancelRequested && (mode=="offline"||mode=="online"||mode=="paused");
        string current=!(bool)m["cua"]?"terminal":(bool)m["foreground"]?"full":"background";
        string label="";
        foreach(ToolStripMenuItem item in desktopMenu.DropDownItems){
            item.Checked=(string)item.Tag==current;
            if(item.Checked)label=item.Text;
        }
        return label;
    }
    Tray() {
        var handle=dispatch.Handle;
        var menu = new ContextMenuStrip();
        state.Enabled=desktopMenu.Enabled=forget.Enabled=pause.Enabled=disconnect.Enabled=false;
        menu.Items.Add(state);
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add(pair);var servers=menu.Items.Add("服务器…",null,delegate{Panel();if(window.Ready)window.Emit(new {type="pick"});else pickOnReady=true;});
        AddMode("terminal","仅终端");AddMode("background","后台控制");AddMode("full","完整控制");
        menu.Items.Add(desktopMenu);
        menu.Items.Add(pause);menu.Items.Add(disconnect);menu.Items.Add(forget);
        menu.Opening+=delegate{servers.Enabled=ready;pair.Visible=pairing==null||!pairing.ContainsFocus;pause.Visible=pause.Enabled;disconnect.Visible=disconnect.Enabled;forget.Visible=forget.Enabled;};
        menu.Items.Add(new ToolStripSeparator());
#if !CLOUDWORK_DEV
        menu.Items.Add("检查更新…",null,delegate{Send(new {action="update"});});
        silentUpdate.Click+=delegate{Send(new {action="silentUpdate",value=!silentUpdate.Checked});};
        menu.Items.Add(silentUpdate);
        var usbMenu=new ToolStripMenuItem("USB 组件");
        usbMenu.DropDownItems.Add("检查助手和接收主控",null,delegate{UsbAction("check");});
        usbMenu.DropDownItems.Add("安装或修复助手…",null,delegate{UsbAction("install");});
        usbMenu.DropDownItems.Add("移除助手…",null,delegate{UsbAction("remove");});
        menu.Items.Add(usbMenu);
        menu.Opening+=delegate{usbMenu.Enabled=ready && !usbBusy;};
#endif
        menu.Items.Add("桌面自检",null,delegate{DesktopCheck();});
        menu.Items.Add("退出",null,delegate{ ExitThread(); });
        icon.DoubleClick+=delegate{Panel();};
        forget.Click+=delegate{
            if(MessageBox.Show("断开并移除本机配对？服务器上的设备记录和备注会保留。",Title,MessageBoxButtons.YesNo,MessageBoxIcon.Question,MessageBoxDefaultButton.Button2)==DialogResult.Yes)
                {cancelRequested=true;Send(new {action="forget"});}
        };
        pair.Click+=delegate{Panel();};
        pause.Click+=delegate{Send(new {action=paused?"resume":"pause"});};
        disconnect.Click+=delegate{cancelRequested=!temporary;Send(new {action="disconnect"});};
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
        DismissAccess();
        desktopMenu.Enabled=false;
        previewWatching=false;
        usbBusy=false;
        activity.Clear();
        if(DateTime.UtcNow-restartWindow>TimeSpan.FromMinutes(2)){restartWindow=DateTime.UtcNow;restarts=0;}
        if(++restarts>3){Tell("设备进程连续退出，请重新启动 CloudWork。");ExitThread();return;}
        // A connecting worker can be enrolling a different server. Never replay the
        // saved binding merely because that process failed during a manual handshake.
        bool resume=!temporary && !cancelRequested && (mode=="online"||mode=="paused"||mode=="retrying");
        bool wasPaused=paused;
        if(!resume && mode=="connecting" && !cancelRequested)Tell("连接已中断。请重新选择服务器。");
        ready=false;mode="starting";lastStatus=null;pause.Enabled=disconnect.Enabled=forget.Enabled=false;
        PaintStatus("正在恢复设备进程",Color.Gray);
        try {StartWorker();if(resume)Send(new {action="reconnect",paused=wasPaused});}
        catch {ExitThread();}
        finally {old.Dispose();}
    }
    void StartWorker() {
        var current=worker=new Process();
        worker.StartInfo=new ProcessStartInfo(Path.Combine(home,"node.exe"),@"clients\windows\tray.mjs"+WorkerChannel) {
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
                Send(new {action="painted",id=m["id"],edge=m.ContainsKey("nativeRead")?activity.PrimaryEdge():0L});
                // Avoid repainting the panel during a desktop capture. Never forward call details.
                if(window!=null && window.PanelVisible && !m.ContainsKey("desktopRead") && !m.ContainsKey("nativeRead"))
                    window.Emit(new {type="pulse"});
                break;
            case "end":activity.End(Convert.ToInt32(m["id"]));break;
            case "idle":activity.Clear();break;
            case "usbComponent":usbBusy=false;MessageBox.Show((string)m["text"],"CloudWork · USB 组件");break;
            case "upgradeBusy":upgradeBusy=(bool)m["value"];break;
            case "status":
                upgradeBusy=m.ContainsKey("upgradeBusy") && (bool)m["upgradeBusy"];
                silentUpdate.Checked=(bool)m["silentUpdate"];
                lastStatus=line;mode=(string)m["state"]; paused=mode=="paused" || (m.ContainsKey("pauseRequested") && (bool)m["pauseRequested"]);
                pause.Text=paused?"恢复":"暂停";
                pause.Enabled=mode=="paused"||mode=="online";disconnect.Enabled=mode!="offline";
                ready=true;bound=(bool)m["bound"];
                temporary=m.ContainsKey("temporary") && (bool)m["temporary"];
                if(mode!="online"||paused||temporary||m.ContainsKey("allowAccessRequests")&&!(bool)m["allowAccessRequests"])DismissAccess();
                int cleanupIssues=m.ContainsKey("usbCleanupIssues")?Convert.ToInt32(m["usbCleanupIssues"]):0;
                if(cleanupIssues>0 && !usbCleanupNotified)Tell("USB 清理未确认，请打开面板检查本机设备状态。");
                usbCleanupNotified=cleanupIssues>0;
                disconnect.Text=!temporary?"断开连接":mode=="waiting"||mode=="connecting"?"取消协助":"结束协助";
                bool trusted=(bool)m["master"] && (bool)m["ssh"];
                if(mode=="offline" && cancelRequested){Unattended(false);cancelRequested=false;}
                string desktopLabel=SyncMode(m,trusted);
                var preview=m.ContainsKey("preview")?m["preview"] as Dictionary<string,object>:null;
                int viewers=mode=="online" && !paused && trusted && preview!=null?Convert.ToInt32(preview["viewers"]):0;
                if(viewers>0 && !previewWatching)Tell("正在共享主屏幕，可从托盘菜单暂停连接。");
                previewWatching=viewers>0;
                forget.Enabled=bound;
                state.ToolTipText=(string)m["host"];
                if(paused) PaintStatus(temporary?"临时协助已暂停":"已暂停",Color.DarkOrange);
                else if(mode=="waiting") PaintStatus("等待协助配对",Color.MediumSlateBlue);
                else if(mode=="online") {
                    if(!temporary && !unattended && !cancelRequested) Unattended(true);
                    if(!trusted)PaintStatus("已连接 · 保留旧授权限制",Color.DarkOrange);
                    else if(viewers>0)PaintStatus((temporary?"临时协助 · ":"")+"屏幕共享中 · "+viewers+" 人观看",Color.OrangeRed);
                    else PaintStatus((temporary?"临时协助中 · ":"已连接 · ")+desktopLabel,temporary?Color.MediumSlateBlue:Color.FromArgb(33,104,239));
                }
                else if(mode=="retrying") PaintStatus("正在自动重连",Color.RoyalBlue);
                else if(mode=="connecting") PaintStatus("连接中",temporary?Color.MediumSlateBlue:Color.RoyalBlue);
                else PaintStatus(trusted?"未连接":"未连接 · 保留旧授权限制",Color.SlateGray);
                if(!String.IsNullOrEmpty(updateId)){
                    try{using(var ok=EventWaitHandle.OpenExisting(updateId))ok.Set();}catch(WaitHandleCannotBeOpenedException){}
                    updateId=null;
                }
                if(window!=null)window.Push(line);break;
            case "forgot":
                Unattended(false);if(window!=null)window.Push(line);
                Tell("已清除本机配对。");break;
            case "browser":
            case "probeResult":case "serverSaved":case "servers":case "address":case "invalidAddress":case "error":
                if(window!=null)window.Push(line);
                if((string)m["type"]=="error"&&(window==null||!window.PanelVisible))Tell((string)m["text"]);break;
            case "accessPrompt":ShowAccess(m);break;
            case "dismissAccess":if(promptId==(string)m["requestId"])DismissAccess();break;
            case "accessNotice":Tell((string)m["text"]);break;
            case "updateAvailable":Tell((string)m["text"]+"。点击“检查更新”即可静默安装。");break;
            case "updateFailed":
            case "update":Tell((string)m["text"]);break;
        }
    }
    string mode="starting",lastStatus;
    bool ready,temporary,bound,pickOnReady,upgradeBusy;
    FlutterWindow window;
    void Panel(){
        if(window==null){
            window=new FlutterWindow(PanelCommand);pairing=window;
            window.FormClosing+=(s,e)=>{
                if(!exiting&&e.CloseReason==CloseReason.UserClosing){e.Cancel=true;window.Emit(new {type="hidden"});window.Hide();}
            };
        }
        window.ShowPanel();
    }
    void PanelCommand(Dictionary<string,object> m){
        if(exiting)return;
        if(!m.ContainsKey("action"))return;
        switch((string)m["action"]){
            case "ready":
                window.Ready=true;window.Emit(new {type="info",machine=Environment.MachineName});
                window.ReportVisibility(true);
                if(lastStatus!=null)window.Push(lastStatus);
                if(pickOnReady){pickOnReady=false;window.Emit(new {type="pick"});}break;
            case "drag":window.DragHeader();break;
            case "maximize":window.ToggleMaximize();break;
            case "minimize":window.WindowState=FormWindowState.Minimized;break;
            case "hide":window.Close();break;
            case "check":DesktopCheck();break;
            case "checkUsb":UsbAction("check");break;
            case "forget":forget.PerformClick();break;
            case "removeHistory":Send(m);break;
            case "removePair":case "switch":
                if(!bound)break;
                cancelRequested=true;Send(new {action=(string)m["action"]=="switch"?"switch":"forget",url=m["url"]});break;
            case "disconnect":disconnect.PerformClick();break;
            case "acceptTrust":if(!temporary)Send(new {action="acceptTrust"});break;
            case "browser":
            case "probe":case "trustServer":case "saveServer":
            case "address":case "connect":case "permissions":case "discover":case "allowAccessRequests":case "silentUpdate":case "update":case "pause":case "resume":Send(m);break;
        }
    }
    void DesktopCheck(){Process.Start(new ProcessStartInfo(Path.Combine(home,"clients","windows","CloudWork.cmd")){WorkingDirectory=home,UseShellExecute=true});}
    protected override void ExitThreadCore(){
        if(exiting)return;exiting=true;DismissAccess();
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
            // Native resize, Win+arrows and Snap; Flutter paints the full client area.
            p.Style=(p.Style&0x7fffffff)|0x00cf0000; // WS_OVERLAPPEDWINDOW, not WS_POPUP
            return p;
        }
    }
    // The Flutter child covers all pixels. Delegate only the native frame hit areas
    // to its same-thread parent; normal pointer input remains with Flutter.
    const int WmHitTest=0x84, HitMaxButton=9;
    sealed class ChildFrame : NativeWindow {
        readonly FlutterWindow owner;
        public ChildFrame(FlutterWindow form,IntPtr hwnd){owner=form;AssignHandle(hwnd);}
        protected override void WndProc(ref Message m){
            if(m.Msg==WmHitTest && owner.FrameHit(m.LParam)!=0){m.Result=new IntPtr(-1);return;} // HTTRANSPARENT
            base.WndProc(ref m);
        }
    }
    readonly ChildFrame childFrame;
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
        // Shared with the 32 dp maximize button beside close in the Flutter header.
        double inset=(size.Width-p.X)/scale,y=p.Y/scale;
        return inset>46 && inset<=78 && y>=10 && y<42 ? HitMaxButton : 0;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct MinMaxInfo { public Point reserved,maxSize,maxPosition,minTrack,maxTrack; }
    [StructLayout(LayoutKind.Sequential)]
    struct Rect { public int left,top,right,bottom; }
    static Size MinSize(double scale){return new Size((int)Math.Ceiling(380*scale),(int)Math.Ceiling(420*scale));}
    static Rectangle Fit(Rectangle bounds,Rectangle work,double scale){
        var min=MinSize(scale);
        int w=Math.Min(work.Width,Math.Max(min.Width,bounds.Width));
        int h=Math.Min(work.Height,Math.Max(min.Height,bounds.Height));
        return new Rectangle(Math.Max(work.X,Math.Min(bounds.X,work.Right-w)),
            Math.Max(work.Y,Math.Min(bounds.Y,work.Bottom-h)),w,h);
    }
    sealed class Position {
        public string monitor;public int x,y,width,height;public bool maximized;
    }
    static readonly string PositionFile=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),Tray.Product,"data","window.json");
    bool startMaximized,wasMaximized;
    bool? reportedMaximized;
    void LoadPosition(){
        Position saved=null;
        try{
            var file=new FileInfo(PositionFile);
            if(file.Exists && file.Length<=2048)saved=json.Deserialize<Position>(File.ReadAllText(PositionFile));
        }catch(Exception e){Debug.WriteLine(e.Message);}
        Screen screen=null;
        if(saved!=null)foreach(var candidate in Screen.AllScreens)if(candidate.DeviceName==saved.monitor)screen=candidate;
        bool center=screen==null;
        var area=(screen??Screen.FromPoint(Cursor.Position)).WorkingArea;
        // Create the HWND on the destination monitor before measuring its effective DPI.
        Location=new Point(area.X+area.Width/2-150,area.Y+area.Height/2-150);
        double scale=ScaleFor(Handle);
        int w=(int)Math.Round((saved==null?390:saved.width)*scale),h=(int)Math.Round((saved==null?520:saved.height)*scale);
        int x=area.X+(center?(area.Width-w)/2:(int)Math.Round(saved.x*scale));
        int y=area.Y+(center?(area.Height-h)/2:(int)Math.Round(saved.y*scale));
        Bounds=Fit(new Rectangle(x,y,w,h),area,scale);
        startMaximized=saved!=null&&saved.maximized;
    }
    void SavePosition(){
        if(!IsHandleCreated||controller==IntPtr.Zero)return;
        try{
            var rect=WindowState==FormWindowState.Normal?Bounds:RestoreBounds;
            if(rect.Width<=0||rect.Height<=0)return;
            var screen=Screen.FromRectangle(rect);var area=screen.WorkingArea;
            double scale=ScaleFor(Handle);
            var saved=new Position{monitor=screen.DeviceName,maximized=wasMaximized,
                x=(int)Math.Round((rect.X-area.X)/scale),y=(int)Math.Round((rect.Y-area.Y)/scale),
                width=(int)Math.Round(rect.Width/scale),height=(int)Math.Round(rect.Height/scale)};
            Directory.CreateDirectory(Path.GetDirectoryName(PositionFile));
            File.WriteAllText(PositionFile,json.Serialize(saved));
        }catch(Exception e){Debug.WriteLine(e.Message);}
    }
    public void ShowPanel(){
        if(WindowState==FormWindowState.Normal&&!Visible)Bounds=Fit(Bounds,Screen.FromRectangle(Bounds).WorkingArea,ScaleFor(Handle));
        Show();
        if(startMaximized){startMaximized=false;WindowState=FormWindowState.Maximized;}
        else if(WindowState==FormWindowState.Minimized)WindowState=wasMaximized?FormWindowState.Maximized:FormWindowState.Normal;
        Activate();FocusView();
    }
    public void ToggleMaximize(){
        WindowState=WindowState==FormWindowState.Maximized?FormWindowState.Normal:FormWindowState.Maximized;
    }
    void ReportWindow(bool force){
        if(WindowState!=FormWindowState.Minimized)wasMaximized=WindowState==FormWindowState.Maximized;
        if(!force && reportedMaximized==wasMaximized)return;
        reportedMaximized=wasMaximized;Emit(new {type="window",maximized=wasMaximized});
    }
    public void DragHeader(){
        // Only enter the native move loop while the primary button is held.
        if(!Visible||GetKeyState(1)>=0)return;
        var pos=Cursor.Position;ReleaseCapture();
        SendMessage(Handle,0xA1,new IntPtr(2),new IntPtr((pos.Y<<16)|(pos.X&65535))); // WM_NCLBUTTONDOWN / HTCAPTION
    }
    // This is the taskbar/Alt+Tab window. Its identity must not depend on the
    // separate, dynamically recolored notification-area icon.
    readonly Icon panelIcon;
    public FlutterWindow(Action<Dictionary<string,object>> handler){
        command=handler;callback=Receive;Text=Tray.Title;StartPosition=FormStartPosition.Manual;
        FormBorderStyle=FormBorderStyle.None;BackColor=Color.FromArgb(241,244,250);
        ShowInTaskbar=true;ShowIcon=true;
        panelIcon=System.Drawing.Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        Icon=panelIcon; // LoadPosition creates the HWND.
        LoadPosition();var parent=Handle;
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
        SetParent(child,parent);childFrame=new ChildFrame(this,child);
        ResizeView();FlutterDesktopViewControllerForceRedraw(controller);
    }
    void ResizeView(){if(child!=IntPtr.Zero && WindowState!=FormWindowState.Minimized)MoveWindow(child,0,0,ClientSize.Width,ClientSize.Height,true);}
    bool? reportedVisible;
    public bool PanelVisible {get{return Ready && Visible && WindowState!=FormWindowState.Minimized;}}
    public void ReportVisibility(bool force=false){
        if(!Ready)return;
        ReportWindow(force);
        bool visible=PanelVisible;
        if(!force && reportedVisible==visible)return;
        reportedVisible=visible;Emit(new {type="visibility",visible=visible});
    }
    protected override void OnVisibleChanged(EventArgs e){base.OnVisibleChanged(e);if(!Visible)SavePosition();ReportVisibility();}
    protected override void OnResizeEnd(EventArgs e){base.OnResizeEnd(e);SavePosition();}
    protected override void OnResize(EventArgs e){base.OnResize(e);ResizeView();ReportVisibility();}
    public void FocusView(){if(child!=IntPtr.Zero)SetFocus(child);}
    protected override void OnActivated(EventArgs e){base.OnActivated(e);FocusView();}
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
                    ResizeView();return;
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
        bool outer=applyingPosition;applyingPosition=true;
        try{base.WndProc(ref m);}finally{applyingPosition=outer;}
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
            SavePosition();
            if(childFrame!=null)childFrame.ReleaseHandle();
            Ready=false;var old=controller;controller=child=IntPtr.Zero;
            FlutterDesktopMessengerSetCallback(messenger,Channel,null,IntPtr.Zero);FlutterDesktopViewControllerDestroy(old);
        }
        base.Dispose(disposing);
        if(disposing && panelIcon!=null)panelIcon.Dispose();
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
