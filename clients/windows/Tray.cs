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
    const string Releases = "https://github.com/ZH40s05/CloudWork/releases";
    readonly string home = AppDomain.CurrentDomain.BaseDirectory;
    readonly NotifyIcon icon = new NotifyIcon();
    readonly Control dispatch = new Control();
    readonly Process worker = new Process();
    readonly JavaScriptSerializer json = new JavaScriptSerializer();
    readonly ToolStripMenuItem state = new ToolStripMenuItem("启动中…");
    readonly ToolStripMenuItem approve = new ToolStripMenuItem("查看待授权请求");
    readonly ToolStripMenuItem pause = new ToolStripMenuItem("暂停接收");
    readonly ToolStripMenuItem disconnect = new ToolStripMenuItem("断开连接");
    readonly ToolStripMenuItem forget = new ToolStripMenuItem("清除本机配对…");
    readonly ToolStripMenuItem pair = new ToolStripMenuItem("配对 / 连接服务器…");
    readonly ToolStripMenuItem startup = new ToolStripMenuItem("登录时启动托盘");
    StreamWriter pipe;
    Form review, pairing;
    string pending, details;
    bool paused, exiting;
    [DllImport("user32.dll")] static extern bool DestroyIcon(IntPtr h);

    [STAThread] static void Main() {
        bool first;
        using (var mutex = new Mutex(true, @"Local\CloudWork.Tray", out first)) {
            if (!first) { MessageBox.Show("CloudWork 已在通知区域运行。", "CloudWork"); return; }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            try { Application.Run(new Tray()); }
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
    void Open(string url) {
        try { Process.Start(new ProcessStartInfo(url){ UseShellExecute=true }); }
        catch { MessageBox.Show("请在浏览器中打开："+url,"CloudWork"); }
    }
    void Send(object data) {
        if(exiting) return;
        try { pipe.WriteLine(json.Serialize(data)); }
        catch(IOException) { ExitThread(); }
    }
    void ToggleStartup() {
        try {
            using (var key=Registry.CurrentUser.CreateSubKey(RunKey)) {
                if(startup.Checked) key.DeleteValue("CloudWork",false);
                else key.SetValue("CloudWork", "\""+Application.ExecutablePath+"\" --login");
                startup.Checked=!startup.Checked;
            }
        } catch(Exception e) { MessageBox.Show(e.Message,"CloudWork"); }
    }
    void Post(Action a) {
        if(exiting) return;
        try { dispatch.BeginInvoke(a); } catch(InvalidOperationException) {}
    }
    Tray() {
        var handle=dispatch.Handle;
        var menu = new ContextMenuStrip();
        approve.Enabled=state.Enabled=forget.Enabled=pair.Enabled=pause.Enabled=disconnect.Enabled=false;
        startup.Checked=Registry.GetValue(@"HKEY_CURRENT_USER\"+RunKey,"CloudWork",null)!=null;
        menu.Items.Add(state);
        menu.Items.Add(approve);menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add(pair);menu.Items.Add(pause);menu.Items.Add(disconnect);menu.Items.Add(forget);
        menu.Items.Add(new ToolStripSeparator()); menu.Items.Add(startup);
        menu.Items.Add("检查更新…",null,delegate{Send(new {action="update"});});
        menu.Items.Add("桌面自检",null,delegate{Process.Start(new ProcessStartInfo(Path.Combine(home,"clients","windows","CloudWork.cmd")){WorkingDirectory=home,UseShellExecute=true});});
        menu.Items.Add("退出 CloudWork",null,delegate{ ExitThread(); });
        approve.Click+=delegate{Review();};
        icon.BalloonTipClicked+=delegate{Review();};
        icon.DoubleClick+=delegate{if(approve.Enabled)Review();else if(pair.Enabled)pair.PerformClick();else Tell(state.Text+" "+state.ToolTipText);};
        forget.Click+=delegate{
            if(MessageBox.Show("清除这台电脑保存的配对凭据？下次连接需新配对码。服务器上的记录请在管理页撤销。","CloudWork Client",MessageBoxButtons.YesNo,MessageBoxIcon.Question,MessageBoxDefaultButton.Button2)==DialogResult.Yes)
                Send(new {action="forget"});
        };
        pair.Click+=delegate{pair.Enabled=false;Send(new {action="discover"});};
        pause.Click+=delegate{Send(new {action=paused?"resume":"pause"});};
        disconnect.Click+=delegate{Send(new {action="disconnect"});};
        startup.Click+=delegate{ToggleStartup();};
        icon.ContextMenuStrip=menu;PaintStatus("启动中",Color.Gray);
        worker.StartInfo=new ProcessStartInfo(Path.Combine(home,"node.exe"),@"clients\windows\tray.mjs") {
            WorkingDirectory=home,CreateNoWindow=true,UseShellExecute=false,RedirectStandardInput=true,
            RedirectStandardOutput=true,RedirectStandardError=true,StandardOutputEncoding=new UTF8Encoding(false)
        };
        worker.EnableRaisingEvents=true;
        worker.OutputDataReceived+=(s,e)=>{if(e.Data!=null)Post(()=>Receive(e.Data));};
        worker.ErrorDataReceived+=delegate{};
        worker.Exited+=delegate{Post(()=>{if(!exiting){MessageBox.Show("设备进程已退出，请重新打开 CloudWork。","CloudWork"); ExitThread();}});};
        worker.Start();
        pipe=new StreamWriter(worker.StandardInput.BaseStream,new UTF8Encoding(false)){AutoFlush=true};
        worker.BeginOutputReadLine();worker.BeginErrorReadLine();
        icon.Visible=true;
        var args=Environment.GetCommandLineArgs();
        if(args.Length==2 && args[1]=="--connect-cua") Send(new {action="reconnect",cua=true});
        else if(args.Length==1) Tell("双击配对服务器，右键可暂停、断开或检查更新。");
    }
    void Receive(string line) {
        var m=json.Deserialize<Dictionary<string,object>>(line);
        switch((string)m["type"]) {
            case "status":
                var mode=(string)m["state"]; paused=mode=="paused";
                pause.Text=paused?"恢复接收":"暂停接收";
                pause.Enabled=paused||mode=="online";disconnect.Enabled=mode!="offline";
                forget.Enabled=pair.Enabled=mode=="offline";
                state.ToolTipText=(string)m["host"];
                if(paused) PaintStatus("已暂停",Color.DarkOrange);
                else if(mode=="online") PaintStatus("已连接",Color.SeaGreen);
                else if(mode=="connecting") PaintStatus("连接中",Color.RoyalBlue);
                else PaintStatus("未连接",Color.SlateGray);
                break;
            case "forgot":Tell("已清除本机配对。");break;
            case "servers": pair.Enabled=true; if(forget.Enabled)Pair(m);break;
            case "error":pair.Enabled=forget.Enabled;MessageBox.Show((string)m["text"],"CloudWork");break;
            case "update":
                if(MessageBox.Show(m["text"]+"\n打开 GitHub 发行页？","CloudWork",MessageBoxButtons.YesNo)==DialogResult.Yes)Open(Releases);break;
            case "request":
                pending=(string)m["id"];approve.Enabled=true;
                details=m["host"]+"\r\n"+m["tool"]+"\r\n\r\n"+m["text"];
                Tell("收到 "+m["tool"]+" 请求。点击查看详情，45 秒未批准将拒绝。");break;
            case "dismiss":
                if(pending==(string)m["id"]){pending=null;approve.Enabled=false;if(review!=null) review.Close();}break;
        }
    }
    static Form Dialog(string title,int width,int height) {
        return new Form {Text=title,ClientSize=new Size(width,height),StartPosition=FormStartPosition.CenterScreen,
            FormBorderStyle=FormBorderStyle.FixedDialog,MaximizeBox=false,MinimizeBox=false,AutoScaleMode=AutoScaleMode.Dpi};
    }
    void Review() {
        if(pending==null)return;
        if(review!=null){review.Activate();return;}
        string id=pending;bool allowed=false;
        var form=review=Dialog("CloudWork · 本次操作授权",540,380);
        var text=new TextBox{Left=16,Top=16,Width=508,Height=296,Multiline=true,ReadOnly=true,ScrollBars=ScrollBars.Vertical,Text=details};
        var deny=new Button{Left=298,Top=328,Width=100,Height=34,Text="拒绝"};
        var allow=new Button{Left=408,Top=328,Width=116,Height=34,Text="仅允许一次"};
        form.Controls.AddRange(new Control[]{text,deny,allow});
        deny.Click+=delegate{form.Close();};allow.Click+=delegate{allowed=true;form.Close();};
        form.CancelButton=deny; form.ActiveControl=deny;
        form.FormClosed+=delegate{
            review=null;details=null;
            if(id==pending){pending=null;approve.Enabled=false;Send(new {action="decision",id=id,allow=allowed});}
        };
        form.Show();form.Activate();
    }
    void Pair(Dictionary<string,object> m) {
        if(pairing!=null){pairing.Activate();return;}
        var form=pairing=Dialog("CloudWork · 连接服务器",476,244);
        var saved=(string)m["url"];
        var address=new ComboBox{Left=18,Top=42,Width=440,Enabled=saved.Length==0};
        foreach(var u in (System.Collections.IEnumerable)m["urls"]) address.Items.Add(u);
        if(address.Items.Count>0)address.SelectedIndex=0;
        var code=new TextBox{Left=18,Top=104,Width=440,UseSystemPasswordChar=true,Enabled=saved.Length==0};
        var cua=new CheckBox{Left=18,Top=146,Width=410,Text="本次允许请求桌面操作（每次另行确认）"};
        var ok=new Button{Left=350,Top=188,Width=108,Height=36,Text="连接"};
        form.Controls.AddRange(new Control[]{
            new Label{Left=18,Top=16,Width=440,Text="服务器地址 · wss://主机名:7576/device"},address,
            new Label{Left=18,Top=80,Width=440,Text=saved.Length==0?"一次性配对码":"使用已保存的配对身份"},code,cua,ok});
        ok.Click+=delegate{Send(new {action="connect",url=address.Text,invite=code.Text,cua=cua.Checked});form.Close();};
        form.FormClosed+=delegate{pairing=null;};form.Show();form.Activate();
    }
    protected override void ExitThreadCore(){
        if(exiting)return;exiting=true;
        icon.Visible=false;icon.Dispose();
        try{pipe.WriteLine(json.Serialize(new {action="quit"}));pipe.Close();}catch(IOException){}
        try{if(!worker.WaitForExit(2500))worker.Kill();}catch(InvalidOperationException){}
        worker.Dispose(); dispatch.Dispose(); base.ExitThreadCore();
    }
}
