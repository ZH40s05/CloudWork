// Small, fixed-purpose handoff. This is the only component that may get a UAC prompt.
// Never execute a script, load user plug-ins, or start/stop a service with this token.
using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

[assembly: AssemblyTitle("CloudWork 服务端升级助手")]
[assembly: AssemblyDescription("退出本账户运行中的 CloudWork 服务端管理窗口")]
[assembly: AssemblyProduct("CloudWork Server")]
[assembly: AssemblyCompany("CloudWork contributors")]

internal static class PrepareUpgrade {
    const string Prefix = @"Local\CloudWork.Server.App.";
    const int Busy = 13, Refused = 17, Mismatch = 18;

    static int Main(string[] args) {
        try {
            int pid; long started;
            if (args.Length != 5 || !Int32.TryParse(args[0], out pid) || pid <= 0 ||
                !Int64.TryParse(args[1], out started) || !Regex.IsMatch(args[2], @"\Arelease-[a-f0-9]{32}\z") ||
                (args[4] != "legacy" && args[4] != "event")) return Mismatch;
            string sid = WindowsIdentity.GetCurrent().User.Value;
            if (args[3] != sid) return Refused; // Never act on behalf of a different admin account.
            string root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "CloudWorkHub");
            string image = Path.Combine(root, args[2], "CloudWorkServer.exe");
            using (var self = Process.GetCurrentProcess())
            using (var app = Process.GetProcessById(pid)) {
                // Hold a handle and recheck everything after the consent dialog. No free-form path arguments.
                if (app.Handle == IntPtr.Zero || app.HasExited || app.SessionId != self.SessionId ||
                    app.StartTime.ToUniversalTime().Ticks != started ||
                    !String.Equals(app.MainModule.FileName, image, StringComparison.OrdinalIgnoreCase) ||
                    !SameUser(app.Handle, sid)) return Mismatch;
                using (EventWaitHandle.OpenExisting(Prefix + sid)) {
                    if (args[4] == "legacy") return ExitLegacy(app) ? 0 : Busy;
                    using (var signal = EventWaitHandle.OpenExisting(Prefix + "Upgrade." + sid + "." + pid))
                        return !app.HasExited && signal.Set() ? 0 : Busy;
                }
            }
        } catch (UnauthorizedAccessException) { return Refused; }
          catch (Exception) { return Busy; }
    }

    [DllImport("advapi32.dll")] static extern bool OpenProcessToken(IntPtr process, int access, out IntPtr token);
    [DllImport("kernel32.dll")] static extern void CloseHandle(IntPtr handle);
    static bool SameUser(IntPtr process, string sid) {
        IntPtr token;
        if (!OpenProcessToken(process, 8, out token)) return false; // TOKEN_QUERY
        try { using (var user = new WindowsIdentity(token)) return user.User.Value == sid; }
        finally { CloseHandle(token); }
    }

    // 0.5.16/17 only: WM_CLOSE hides their tray instead of exiting. WM_QUIT runs their normal finally block.
    delegate bool Visit(IntPtr hwnd, IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumWindows(Visit visit, IntPtr data);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w, out uint pid);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr w, StringBuilder s, int n);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr w, StringBuilder s, int n);
    [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr w);
    [DllImport("user32.dll")] static extern bool PostThreadMessage(uint id,uint msg,IntPtr w,IntPtr l);
    static bool ExitLegacy(Process app) {
      uint thread=0; int found=0;
      EnumWindows(delegate(IntPtr w,IntPtr data) {
        uint pid; uint t=GetWindowThreadProcessId(w,out pid);
        if(pid!=app.Id || !IsWindowEnabled(w))return true;
        var text=new StringBuilder(128); GetWindowText(w,text,128);
        if(text.ToString()!="CloudWork 服务端")return true;
        GetClassName(w,text,128);
        if(text.ToString().StartsWith("WindowsForms10.Window.",StringComparison.Ordinal)){thread=t;found++;}
        return true;
      },IntPtr.Zero);
      return found==1 && thread!=0 && !app.HasExited && PostThreadMessage(thread,0x12,IntPtr.Zero,IntPtr.Zero);
    }
}
