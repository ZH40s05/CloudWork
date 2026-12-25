// CloudWork USB/IP service, built with the in-box .NET Framework C# compiler.
// UsbExport and UsbImport run in-process; see build-helper.ps1.
//
//   --install [--app <dir>] [--result <jsonPath>] [--dry-run] [--user-sid <sid>]
//       ("--install <dir>" is accepted as an alias for "--install --app <dir>".)
//       <dir> holds usbip\Drivers. The service binary is this running image.
//       Copies this helper and pinned driver files into C:\Program Files\CloudWork
//       (writable by administrators only), stages only the export INF on explicit request, and
//       runs the helper service as LocalSystem. No package launcher, external service, firewall rule or USB hub
//       restart is performed. Relaunches itself with UAC when not elevated.
//   --uninstall
//       Stops only the matching helper service; leaves system devices and user data alone.
//   --service --sid <sid>
//       Windows service: serves \\.\pipe\CloudWorkUsbHelper for one allowed user SID.
//   --console --sid <sid> [--bin-dir <dir>] [--pipe-name <name>]
//       The same pipe server in a console, for tests.

using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

static class UsbHelper {
    const string PipeName = "CloudWorkUsbHelper";
    const string ServiceName = "CloudWorkUsbHelper";
    const string DisplayName = "CloudWork USB helper";
    const string HelperFileName = "CloudWorkUsbHelper.exe";
    static readonly string ProtectedRoot = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "CloudWork");
    const string InstallMutexName = @"Global\CloudWorkUsbHelper.Install";
    const int ReadTimeoutMs = 10000;
    const int RunPhaseTimeoutMs = 45000;   // above the worst case of a command: 15 s run + tree kill + reader joins
    const int DrainTimeoutMs = 10000;
    const int OutputLimit = 1024 * 1024;
    const int RequestLimit = 64 * 1024;
    const int ElevationWaitMs = 170000;    // how long the UAC prompt may stay unanswered
    const int InstallWaitMs = 1200000;     // how long an elevated install may run after it has started
    const int MutexWaitMs = 30000;

    static readonly string SelfPath = Assembly.GetExecutingAssembly().Location;
    static readonly string SelfDir = Path.GetDirectoryName(SelfPath);
    static readonly Regex TokenPattern = new Regex(@"\A[0-9a-f]{32}\z", RegexOptions.CultureInvariant);
    static readonly Regex PipeNamePattern = new Regex(@"\A[A-Za-z0-9._-]{1,64}\z", RegexOptions.CultureInvariant);
    static readonly HashSet<string> AdminSids = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
        "S-1-5-32-544", "S-1-5-18", "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464" };

    // Exit codes: 0 success, 1 a step failed, 2 usage, 3 UAC declined, 4 relaunch failed, 5 result not written,
    // 6 the UAC prompt stayed unanswered, 7 another install is running, 8 the elevated install timed out.
    static int Main(string[] args) {
        try {
            if (args.Length == 0) return Usage();
            switch (args[0]) {
                case "--install": return Install(args);
                case "--uninstall": return Uninstall(args);
                case "--service": return Service(args);
                case "--console": return ConsoleMode(args);
                default: return Usage();
            }
        } catch (Exception e) {
            try { Console.Error.WriteLine("CloudWorkUsbHelper: " + e.Message); } catch { }
            return 1;
        }
    }

    static int Usage() {
        Console.Error.WriteLine("用法:");
        Console.Error.WriteLine("  CloudWorkUsbHelper --install [--app <dir>] [--result <jsonPath>] [--dry-run] [--user-sid <sid>]");
        Console.Error.WriteLine("  CloudWorkUsbHelper --uninstall");
        Console.Error.WriteLine("  CloudWorkUsbHelper --service --sid <sid>");
        Console.Error.WriteLine("  CloudWorkUsbHelper --console --sid <sid> [--bin-dir <dir>] [--pipe-name <name>]");
        return 2;
    }

    sealed class Options {
        public string App, Result, UserSid, Sid, BinDir, PipeName, Token;
        public bool DryRun;
    }

    static bool ParseOptions(string[] args, Options o, out string error) {
        error = null;
        for (int i = 1; i < args.Length; i++) {
            string a = args[i];
            if (a == "--dry-run") {
                if (o.DryRun) { error = "重复的选项 --dry-run"; return false; }
                o.DryRun = true;
                continue;
            }
            if (a == "--result" || a == "--user-sid" || a == "--sid" || a == "--bin-dir" || a == "--app" || a == "--token" || a == "--pipe-name") {
                if (i + 1 >= args.Length || args[i + 1].Length == 0) { error = "选项缺少取值：" + a; return false; }
                string v = args[++i];
                if (a == "--result") { if (o.Result != null) { error = "重复的选项 --result"; return false; } o.Result = v; }
                else if (a == "--user-sid") { if (o.UserSid != null) { error = "重复的选项 --user-sid"; return false; } o.UserSid = v; }
                else if (a == "--sid") { if (o.Sid != null) { error = "重复的选项 --sid"; return false; } o.Sid = v; }
                else if (a == "--bin-dir") { if (o.BinDir != null) { error = "重复的选项 --bin-dir"; return false; } o.BinDir = v; }
                else if (a == "--pipe-name") { if (o.PipeName != null) { error = "重复的选项 --pipe-name"; return false; } o.PipeName = v; }
                else if (a == "--token") {
                    if (o.Token != null) { error = "重复的选项 --token"; return false; }
                    if (!TokenPattern.IsMatch(v)) { error = "无效的 --token"; return false; }
                    o.Token = v;
                } else {
                    if (o.App != null) { error = "重复的 --app 或位置参数"; return false; }
                    o.App = v;
                }
                continue;
            }
            if (a.StartsWith("--", StringComparison.Ordinal)) { error = "未知选项：" + a; return false; }
            if (o.App != null) { error = "多余的位置参数：" + a; return false; }
            o.App = a;
        }
        return true;
    }

    static bool Only(Options o, bool app, bool result, bool userSid, bool sid, bool binDir, bool pipeName, bool dryRun, bool token, out string error) {
        error = null;
        if (o.App != null && !app) error = "该模式不接受 --app 或位置参数";
        else if (o.Result != null && !result) error = "该模式不接受 --result";
        else if (o.UserSid != null && !userSid) error = "该模式不接受 --user-sid";
        else if (o.Sid != null && !sid) error = "该模式不接受 --sid";
        else if (o.BinDir != null && !binDir) error = "该模式不接受 --bin-dir";
        else if (o.PipeName != null && !pipeName) error = "该模式不接受 --pipe-name";
        else if (o.DryRun && !dryRun) error = "该模式不接受 --dry-run";
        else if (o.Token != null && !token) error = "该模式不接受 --token";
        return error == null;
    }

    internal static bool IsElevated() {
        using (WindowsIdentity id = WindowsIdentity.GetCurrent())
            return id.IsSystem || new WindowsPrincipal(id).IsInRole(WindowsBuiltInRole.Administrator);
    }

    // A real account SID: never a well-known SID (Everyone, Users, SYSTEM, Administrators...) or a service/capability SID.
    internal static SecurityIdentifier ParseUserSid(string text) {
        SecurityIdentifier sid = new SecurityIdentifier(text);
        foreach (WellKnownSidType known in Enum.GetValues(typeof(WellKnownSidType)))
            if (sid.IsWellKnown(known)) throw new ArgumentException("不接受系统内置 SID：" + text);
        foreach (string prefix in new string[] { "S-1-5-80-", "S-1-5-83-", "S-1-15-3-" })
            if (sid.Value.StartsWith(prefix, StringComparison.Ordinal)) throw new ArgumentException("不接受服务或能力 SID：" + text);
        return sid;
    }

    [DllImport("kernel32.dll")] static extern uint WTSGetActiveConsoleSessionId();
    [DllImport("wtsapi32.dll", SetLastError = true)] static extern bool WTSQueryUserToken(uint sessionId, out IntPtr token);
    [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    static extern bool WTSQuerySessionInformationW(IntPtr server, int sessionId, int infoClass, out IntPtr buffer, out int bytes);
    [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr memory);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

    // The user physically at the console; falls back to the current user when nobody is logged on there.
    internal static SecurityIdentifier ResolveInteractiveUser() {
        try {
            uint session = WTSGetActiveConsoleSessionId();
            if (session != 0xFFFFFFFF) {
                IntPtr token;
                if (WTSQueryUserToken(session, out token)) {
                    try { using (WindowsIdentity id = new WindowsIdentity(token)) return id.User; }
                    finally { CloseHandle(token); }
                }
                string user = SessionInfo(session, 5), domain = SessionInfo(session, 7);
                if (!string.IsNullOrEmpty(user)) {
                    try {
                        string name = string.IsNullOrEmpty(domain) ? user : domain + "\\" + user;
                        return (SecurityIdentifier)new NTAccount(name).Translate(typeof(SecurityIdentifier));
                    } catch { }
                }
            }
        } catch { }
        return WindowsIdentity.GetCurrent().User;
    }

    static string SessionInfo(uint session, int infoClass) {
        IntPtr buffer; int bytes;
        if (!WTSQuerySessionInformationW(IntPtr.Zero, (int)session, infoClass, out buffer, out bytes)) return null;
        try { return Marshal.PtrToStringUni(buffer); } finally { WTSFreeMemory(buffer); }
    }

    // Windows command-line quoting (no shell is ever used; this only builds the argument string of CreateProcess).
    internal static string Quote(string arg) {
        if (arg.Length > 0 && arg.IndexOfAny(new char[] { ' ', '\t', '\n', '\v', '\"' }) < 0) return arg;
        StringBuilder b = new StringBuilder("\"");
        for (int i = 0; i < arg.Length; i++) {
            int backslashes = 0;
            while (i < arg.Length && arg[i] == '\\') { backslashes++; i++; }
            if (i == arg.Length) { b.Append('\\', backslashes * 2); break; }
            if (arg[i] == '\"') { b.Append('\\', backslashes * 2 + 1); b.Append('\"'); }
            else { b.Append('\\', backslashes); b.Append(arg[i]); }
        }
        return b.Append('\"').ToString();
    }

    internal static string JoinArguments(string[] args) {
        return string.Join(" ", Array.ConvertAll(args, Quote));
    }

    internal static void Log(string message) {
        try { EventLog.WriteEntry(ServiceName, message, EventLogEntryType.Warning); } catch { }
    }

    // A path is unsafe for a LocalSystem service unless every Allow entry that grants write points at an
    // administrator SID and the owner is an administrator too (the owner can always rewrite the DACL).
    // An ACL that cannot be read is treated as unsafe.
    internal static bool InsecureAcl(string path, bool directory) {
        const FileSystemRights writable = FileSystemRights.WriteData | FileSystemRights.AppendData | FileSystemRights.WriteExtendedAttributes
            | FileSystemRights.WriteAttributes | FileSystemRights.Delete | FileSystemRights.DeleteSubdirectoriesAndFiles
            | FileSystemRights.ChangePermissions | FileSystemRights.TakeOwnership;
        try {
            FileSystemSecurity acl = directory
                ? (FileSystemSecurity)Directory.GetAccessControl(path, AccessControlSections.Access | AccessControlSections.Owner)
                : (FileSystemSecurity)File.GetAccessControl(path, AccessControlSections.Access | AccessControlSections.Owner);
            SecurityIdentifier owner = acl.GetOwner(typeof(SecurityIdentifier)) as SecurityIdentifier;
            if (owner == null || !AdminSids.Contains(owner.Value)) return true;
            foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, true, typeof(SecurityIdentifier))) {
                if (rule.AccessControlType != AccessControlType.Allow) continue;
                if ((rule.FileSystemRights & writable) == 0) continue;
                SecurityIdentifier who = rule.IdentityReference as SecurityIdentifier;
                if (who == null || !AdminSids.Contains(who.Value)) return true;
            }
            return false;
        } catch { return true; }
    }

    internal static bool HasCreatorOwner(string dir) {
        try {
            DirectorySecurity acl = Directory.GetAccessControl(dir, AccessControlSections.Access);
            foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, true, typeof(SecurityIdentifier))) {
                SecurityIdentifier who = rule.IdentityReference as SecurityIdentifier;
                if (who != null && who.Value == "S-1-3-0") return true;
            }
        } catch { }
        return false;
    }

    // Keeps the Program Files permissions but drops CREATOR OWNER, which would hand every later file in the tree
    // to whoever created it, and makes the inherited entries explicit so nothing else can flow in.
    internal static bool HardenDirectory(string dir, SetupResult r) {
        try {
            DirectorySecurity acl = Directory.GetAccessControl(dir, AccessControlSections.Access);
            List<FileSystemAccessRule> creatorRules = new List<FileSystemAccessRule>();
            foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, true, typeof(SecurityIdentifier))) {
                SecurityIdentifier who = rule.IdentityReference as SecurityIdentifier;
                if (who != null && who.Value == "S-1-3-0") creatorRules.Add(rule);
            }
            if (creatorRules.Count == 0 && acl.AreAccessRulesProtected) return true;
            acl.SetAccessRuleProtection(true, true);
            foreach (FileSystemAccessRule rule in creatorRules) acl.RemoveAccessRuleSpecific(rule);
            Directory.SetAccessControl(dir, acl);
            return true;
        } catch (Exception e) {
            r.Errors.Add("无法加固受保护目录 " + dir + "：" + e.Message);
            return false;
        }
    }

    // The protected root and its sub-directories: created if missing, hardened, and refused when a non-administrator
    // could write to any of them.
    static bool EnsureProtectedRoot(SetupResult r) {
        string[] dirs = { ProtectedRoot, Path.Combine(ProtectedRoot, "usbip"), Path.Combine(ProtectedRoot, "usbip", "Drivers"), Path.Combine(ProtectedRoot, "logs") };
        try {
            foreach (string dir in dirs) Directory.CreateDirectory(dir);
        } catch (Exception e) {
            r.Errors.Add("无法创建受保护目录 " + ProtectedRoot + "：" + e.Message);
            return false;
        }
        foreach (string dir in dirs) {
            if (HardenDirectory(dir, r) && !InsecureAcl(dir, true)) continue;
            r.Errors.Add("受保护目录可被非管理员写入，拒绝使用：" + dir);
            return false;
        }
        return true;
    }

    // An existing destination keeps its own ACL when it is overwritten, so one that is not admin-only is removed
    // first and then recreated with the ACL inherited from the protected directory.
    static bool PrepareDestination(string dest, SetupResult r) {
        if (File.Exists(dest) && (File.GetAttributes(dest) & FileAttributes.ReparsePoint) != 0) return false;
        if (!File.Exists(dest) || !InsecureAcl(dest, false)) return true;
        try { File.Delete(dest); return true; }
        catch (Exception e) { r.Errors.Add("受保护副本的权限不安全且无法重写：" + dest + "：" + e.Message); return false; }
    }
// Minimal strict JSON reader and an ASCII-only writer; no dependency on System.Web.Extensions.
internal static class Json {
    sealed class JsonError : Exception {
        public JsonError(string message) : base(message) { }
    }

    // Numbers are validated but not converted: no allowlisted argument is ever a JSON number.
    public static readonly object Number = new object();

    public static object Parse(string text) {
        Parser parser = new Parser(text);
        parser.SkipSpace();
        object value = parser.ParseValue(0);
        parser.SkipSpace();
        if (parser.Position != text.Length) throw new JsonError("trailing content");
        return value;
    }

    sealed class Parser {
        readonly string text;
        public int Position;

        public Parser(string text) { this.text = text; }

        public void SkipSpace() {
            while (Position < text.Length) {
                char c = text[Position];
                if (c != ' ' && c != '\t' && c != '\r' && c != '\n') break;
                Position++;
            }
        }

        public object ParseValue(int depth) {
            if (depth > 16) throw new JsonError("nested too deep");
            if (Position >= text.Length) throw new JsonError("unexpected end");
            switch (text[Position]) {
                case '{': return ParseObject(depth);
                case '[': return ParseArray(depth);
                case '"': return ParseString();
                case 't': Literal("true"); return true;
                case 'f': Literal("false"); return false;
                case 'n': Literal("null"); return null;
                default: return ParseNumber();
            }
        }

        void Literal(string word) {
            if (Position + word.Length > text.Length || string.CompareOrdinal(text, Position, word, 0, word.Length) != 0)
                throw new JsonError("invalid literal");
            Position += word.Length;
        }

        bool Take(char c) {
            if (Position < text.Length && text[Position] == c) { Position++; return true; }
            return false;
        }

        object ParseObject(int depth) {
            Position++;
            Dictionary<string, object> map = new Dictionary<string, object>(StringComparer.Ordinal);
            SkipSpace();
            if (Take('}')) return map;
            while (true) {
                SkipSpace();
                if (Position >= text.Length || text[Position] != '"') throw new JsonError("object key must be a string");
                string key = ParseString();
                if (map.ContainsKey(key)) throw new JsonError("duplicate key");
                SkipSpace();
                if (!Take(':')) throw new JsonError("missing colon");
                SkipSpace();
                map[key] = ParseValue(depth + 1);
                SkipSpace();
                if (Take(',')) continue;
                if (Take('}')) return map;
                throw new JsonError("malformed object");
            }
        }

        object ParseArray(int depth) {
            Position++;
            List<object> list = new List<object>();
            SkipSpace();
            if (Take(']')) return list;
            while (true) {
                SkipSpace();
                list.Add(ParseValue(depth + 1));
                SkipSpace();
                if (Take(',')) continue;
                if (Take(']')) return list;
                throw new JsonError("malformed array");
            }
        }

        string ParseString() {
            Position++;
            StringBuilder b = new StringBuilder();
            while (true) {
                if (Position >= text.Length) throw new JsonError("unterminated string");
                char c = text[Position++];
                if (c == '"') return b.ToString();
                if (c < 0x20) throw new JsonError("control character in string");
                if (c != '\\') { b.Append(c); continue; }
                if (Position >= text.Length) throw new JsonError("unterminated escape");
                char e = text[Position++];
                switch (e) {
                    case '"': b.Append('"'); break;
                    case '\\': b.Append('\\'); break;
                    case '/': b.Append('/'); break;
                    case 'b': b.Append('\b'); break;
                    case 'f': b.Append('\f'); break;
                    case 'n': b.Append('\n'); break;
                    case 'r': b.Append('\r'); break;
                    case 't': b.Append('\t'); break;
                    case 'u': {
                        int code = Hex4();
                        if (code >= 0xD800 && code <= 0xDBFF) {
                            if (Position + 1 >= text.Length || text[Position] != '\\' || text[Position + 1] != 'u')
                                throw new JsonError("lone surrogate");
                            Position += 2;
                            int low = Hex4();
                            if (low < 0xDC00 || low > 0xDFFF) throw new JsonError("lone surrogate");
                            b.Append((char)code);
                            b.Append((char)low);
                        } else if (code >= 0xDC00 && code <= 0xDFFF) {
                            throw new JsonError("lone surrogate");
                        } else {
                            b.Append((char)code);
                        }
                        break;
                    }
                    default: throw new JsonError("invalid escape");
                }
            }
        }

        int Hex4() {
            if (Position + 4 > text.Length) throw new JsonError("short unicode escape");
            int value = 0;
            for (int i = 0; i < 4; i++) {
                char c = text[Position++];
                int digit;
                if (c >= '0' && c <= '9') digit = c - '0';
                else if (c >= 'a' && c <= 'f') digit = c - 'a' + 10;
                else if (c >= 'A' && c <= 'F') digit = c - 'A' + 10;
                else throw new JsonError("invalid unicode escape");
                value = value * 16 + digit;
            }
            return value;
        }

        object ParseNumber() {
            int start = Position;
            Take('-');
            if (Position >= text.Length) throw new JsonError("invalid number");
            if (text[Position] == '0') Position++;
            else if (text[Position] >= '1' && text[Position] <= '9') { while (Position < text.Length && text[Position] >= '0' && text[Position] <= '9') Position++; }
            else throw new JsonError("invalid number");
            if (Take('.')) {
                int digits = Position;
                while (Position < text.Length && text[Position] >= '0' && text[Position] <= '9') Position++;
                if (Position == digits) throw new JsonError("invalid number");
            }
            if (Position < text.Length && (text[Position] == 'e' || text[Position] == 'E')) {
                Position++;
                if (Position < text.Length && (text[Position] == '+' || text[Position] == '-')) Position++;
                int digits = Position;
                while (Position < text.Length && text[Position] >= '0' && text[Position] <= '9') Position++;
                if (Position == digits) throw new JsonError("invalid number");
            }
            if (Position == start) throw new JsonError("invalid value");
            return Json.Number;
        }
    }

    public static string Write(object value, bool pretty) {
        StringBuilder b = new StringBuilder();
        WriteValue(b, value, pretty, 0);
        return b.ToString();
    }

    static void WriteValue(StringBuilder b, object value, bool pretty, int indent) {
        if (value == null) { b.Append("null"); return; }
        if (value is string) { WriteString(b, (string)value); return; }
        if (value is bool) { b.Append((bool)value ? "true" : "false"); return; }
        if (value is int || value is long || value is uint) { b.Append(Convert.ToString(value, CultureInfo.InvariantCulture)); return; }
        IDictionary<string, object> map = value as IDictionary<string, object>;
        if (map != null) {
            if (map.Count == 0) { b.Append("{}"); return; }
            b.Append('{');
            bool first = true;
            foreach (KeyValuePair<string, object> pair in map) {
                if (!first) b.Append(',');
                first = false;
                NewLine(b, pretty, indent + 1);
                WriteString(b, pair.Key);
                b.Append(':');
                if (pretty) b.Append(' ');
                WriteValue(b, pair.Value, pretty, indent + 1);
            }
            NewLine(b, pretty, indent);
            b.Append('}');
            return;
        }
        IEnumerable list = value as IEnumerable;
        if (list != null) {
            bool any = false;
            b.Append('[');
            foreach (object item in list) {
                if (any) b.Append(',');
                any = true;
                NewLine(b, pretty, indent + 1);
                WriteValue(b, item, pretty, indent + 1);
            }
            if (any) NewLine(b, pretty, indent);
            b.Append(']');
            return;
        }
        WriteString(b, value.ToString());
    }

    static void NewLine(StringBuilder b, bool pretty, int indent) {
        if (!pretty) return;
        b.Append('\n');
        b.Append(' ', indent * 2);
    }

    // Every non-ASCII character is written as \uXXXX, so the output is pure ASCII whatever the reader assumes.
    static void WriteString(StringBuilder b, string s) {
        b.Append('"');
        foreach (char c in s) {
            if (c == '"') b.Append("\\\"");
            else if (c == '\\') b.Append("\\\\");
            else if (c == '\b') b.Append("\\b");
            else if (c == '\f') b.Append("\\f");
            else if (c == '\n') b.Append("\\n");
            else if (c == '\r') b.Append("\\r");
            else if (c == '\t') b.Append("\\t");
            else if (c < 0x20 || c > 0x7E) b.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
            else b.Append(c);
        }
        b.Append('"');
    }
}
internal sealed class Reply {
    public int Code;
    public string Out = "";
    public string Err = "";

    // One JSON line of pure ASCII.
    public string ToJson() {
        Dictionary<string, object> map = new Dictionary<string, object>();
        map["code"] = Code;
        map["out"] = Out;
        map["err"] = Err;
        return Json.Write(map, false);
    }
}

internal sealed class ProcResult {
    public int Code;
    public string Out = "";
    public string Err = "";
    public bool TimedOut;
}

// Reads one stream to EOF, keeping at most 1 MB and discarding the rest so the child never blocks on a full pipe.
sealed class Sink {
    readonly StringBuilder text = new StringBuilder();

    public void Pump(StreamReader reader) {
        char[] buffer = new char[8192];
        try {
            int n;
            while ((n = reader.Read(buffer, 0, buffer.Length)) > 0) {
                lock (text) {
                    int room = UsbHelper.OutputLimit - text.Length;
                    if (room > 0) text.Append(buffer, 0, Math.Min(n, room));
                }
            }
        } catch { }
    }

    public string Text { get { lock (text) return text.ToString(); } }
}

sealed class RequestTooLarge : Exception { }

// Keep one listener reserved and bounded active streams under the restricted ACL.
// A long-lived export remains cancellable by closing its stream; later requests can run concurrently.
sealed class PipeServer {
    const int Capacity = 16;
    readonly SecurityIdentifier user;
    readonly string name;
    readonly ManualResetEvent stopping = new ManualResetEvent(false);
    readonly Semaphore slots = new Semaphore(Capacity, Capacity);
    readonly object gate = new object();
    readonly HashSet<NamedPipeServerStream> active = new HashSet<NamedPipeServerStream>();
    NamedPipeServerStream listener;

    public PipeServer(SecurityIdentifier user, string unused, string pipeName) { this.user = user; name = pipeName; }
    public void Open() { listener = CreatePipe(name, true, user); }

    static void Close(NamedPipeServerStream pipe) {
        if (pipe == null) return;
        CancelIo(pipe);
        try { pipe.Dispose(); } catch { }
    }

    public void Stop() {
        stopping.Set();
        lock (gate) { Close(listener); foreach (NamedPipeServerStream stream in active) Close(stream); }
    }

    public void Drain() {
        var watch = Stopwatch.StartNew();
        lock (gate) while (active.Count != 0 && watch.ElapsedMilliseconds < 15000) Monitor.Wait(gate, 100);
    }

    public void Run() {
        try {
            while (!stopping.WaitOne(0) && WaitHandle.WaitAny(new WaitHandle[] { stopping, slots }) == 1) {
                NamedPipeServerStream pending;
                lock (gate) { pending = listener; }
                pending.WaitForConnection();
                if (stopping.WaitOne(0)) { Close(pending); return; }
                lock (gate) {
                    active.Add(pending);
                    if (!stopping.WaitOne(0)) listener = CreatePipe(name, false, user);
                }
                new Thread(Serve) { IsBackground = true }.Start(pending);
            }
        } catch (Exception e) {
            if (!stopping.WaitOne(0)) Log("USB/IP 管道已中断：" + e.Message);
        } finally { Stop(); }
    }

    void Serve(object state) {
        NamedPipeServerStream stream = (NamedPipeServerStream)state;
        using (Timer deadline = new Timer(delegate { Close(stream); }, null, ReadTimeoutMs, Timeout.Infinite)) {
            try {
                byte[] line = ReadRequest(stream);
                if (line == null) return;
                deadline.Change(RunPhaseTimeoutMs, Timeout.Infinite);
                string busid; bool bind;
                Reply reply = Dispatch(line, out busid, out bind);
                using (var receipt = busid == null ? null : new UsbExport.Receipt(busid)) {
                    if (receipt != null) {
                        try { receipt.Prepare(bind); reply.Out = "capture:" + receipt.Id; }
                        catch (Exception e) { reply = Refused(e.Message); }
                    }
                    deadline.Change(DrainTimeoutMs, Timeout.Infinite);
                    WriteReply(stream, reply);
                    if (receipt != null && reply.Code == 0 && !stopping.WaitOne(0)) {
                        deadline.Change(Timeout.Infinite, Timeout.Infinite);
                        UsbExport.Run(stream, busid, bind, receipt);
                    }
                }
            } catch (IOException) {
            } catch (ObjectDisposedException) {
            } catch (Exception e) { Log("USB/IP 请求中止：" + e.Message); }
            finally {
                Close(stream);
                lock (gate) { active.Remove(stream); Monitor.PulseAll(gate); }
                slots.Release();
            }
        }
    }
}

sealed class HelperService : ServiceBase {
    readonly SecurityIdentifier user;
    readonly string binDir;
    readonly object gate = new object();
    PipeServer server;
    Thread thread;

    public HelperService(SecurityIdentifier user, string binDir) {
        this.user = user;
        this.binDir = binDir;
        ServiceName = UsbHelper.ServiceName;
        CanStop = true;
        CanShutdown = true;
        AutoLog = true;
    }

    protected override void OnStart(string[] args) {
        lock (gate) {
            if (server != null) return;   // already started
            PipeServer next = new PipeServer(user, binDir, UsbHelper.PipeName);
            try {
                next.Open();
            } catch (Exception e) {
                UsbHelper.Log("无法创建管道 " + UsbHelper.PipeName + "（名称已被占用）：" + e.Message);
                throw;   // the service must not start when it cannot own the pipe name
            }
            server = next;
            thread = new Thread(server.Run);
            thread.IsBackground = true;
            thread.Start();
        }
    }

    protected override void OnStop() {
        PipeServer current;
        Thread worker;
        lock (gate) { current = server; worker = thread; }
        if (current != null) current.Stop();
        if (worker != null) worker.Join(3000);
        if (current != null) current.Drain();
    }

    protected override void OnShutdown() { OnStop(); }
}
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CancelIoEx(SafeHandle handle, IntPtr overlapped);

    static void CancelIo(NamedPipeServerStream stream) {
        try { CancelIoEx(stream.SafePipeHandle, IntPtr.Zero); } catch { }
    }

    // Read/write for the one allowed user, full control for SYSTEM and Administrators, nobody else.
    // The pipe access mask bits are the file access mask bits, so the three rules are written as an SDDL DACL.
    internal static string PipeSddl(SecurityIdentifier user) {
        return "D:"
            + Ace(PipeAccessRights.FullControl, new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null))
            + Ace(PipeAccessRights.FullControl, new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null))
            + Ace(PipeAccessRights.ReadWrite | PipeAccessRights.Synchronize | PipeAccessRights.CreateNewInstance, user);
    }

    static string Ace(PipeAccessRights rights, SecurityIdentifier who) {
        return "(A;;0x" + ((int)rights).ToString("X8", CultureInfo.InvariantCulture) + ";;;" + who.Value + ")";
    }

    [StructLayout(LayoutKind.Sequential)]
    struct SECURITY_ATTRIBUTES {
        public int nLength;
        public IntPtr lpSecurityDescriptor;
        [MarshalAs(UnmanagedType.Bool)] public bool bInheritHandle;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateNamedPipeW(string name, int openMode, int pipeMode, int maxInstances, int outBufferSize, int inBufferSize, int defaultTimeout, ref SECURITY_ATTRIBUTES attributes);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string sddl, int revision, out IntPtr descriptor, out uint length);
    [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr memory);

    // Overlapped duplex I/O permits transfer replies while the next USB/IP read is pending. The first instance is
    // created with FILE_FLAG_FIRST_PIPE_INSTANCE, so a pipe name that someone else already owns cannot be joined.
    internal static NamedPipeServerStream CreatePipe(string name, bool first, SecurityIdentifier user) {
        IntPtr descriptor = IntPtr.Zero;
        try {
            uint length;
            if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(PipeSddl(user), 1, out descriptor, out length))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            SECURITY_ATTRIBUTES attributes = new SECURITY_ATTRIBUTES();
            attributes.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
            attributes.lpSecurityDescriptor = descriptor;
            attributes.bInheritHandle = false;
            int openMode = 0x40000003;            // FILE_FLAG_OVERLAPPED | PIPE_ACCESS_DUPLEX
            if (first) openMode |= 0x00080000;    // FILE_FLAG_FIRST_PIPE_INSTANCE
            const int pipeMode = 0x8;             // PIPE_TYPE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS
            IntPtr handle = CreateNamedPipeW(@"\\.\pipe\" + name, openMode, pipeMode, 255, 65536, 65536, 0, ref attributes);
            if (handle == IntPtr.Zero || handle.ToInt64() == -1) throw new Win32Exception(Marshal.GetLastWin32Error());
            return new NamedPipeServerStream(PipeDirection.InOut, true, false, new SafePipeHandle(handle, true));
        } finally {
            if (descriptor != IntPtr.Zero) LocalFree(descriptor);
        }
    }

    // Reads one request line. Returns null when the client closed without sending anything (a presence probe).
    static byte[] ReadRequest(NamedPipeServerStream stream) {
        MemoryStream buffer = new MemoryStream();
        byte[] chunk = new byte[4096];
        while (true) {
            int n = stream.Read(chunk, 0, chunk.Length);
            if (n == 0) break;
            int end = Array.IndexOf(chunk, (byte)'\n', 0, n);
            if (end >= 0) { buffer.Write(chunk, 0, end); return buffer.ToArray(); }
            if (buffer.Length + n > RequestLimit) throw new RequestTooLarge();
            buffer.Write(chunk, 0, n);
        }
        return buffer.Length == 0 ? null : buffer.ToArray();
    }

    static void WriteReply(NamedPipeServerStream stream, Reply reply) {
        byte[] bytes = Encoding.ASCII.GetBytes(reply.ToJson() + "\n");
        stream.Write(bytes, 0, bytes.Length);
        stream.Flush();
        // Flush is sufficient for the byte-mode pipe; WaitForPipeDrain is unsupported on some wrapped handles.
    }

    static Reply Refused(string message) { return new Reply { Code = 64, Err = message }; }

    static bool BusId(string s) {
        return s.Length <= 31 && Regex.IsMatch(s, @"\A[0-9]+-[0-9]+(?:\.[0-9]+)*\z", RegexOptions.CultureInvariant);
    }

    // No executable names, driver paths, arbitrary addresses or service controls.
    static Reply Dispatch(byte[] request, out string busid, out bool bind) {
        busid = null; bind = false;
        string text;
        try { text = new UTF8Encoding(false, true).GetString(request); }
        catch { return Refused("USB/IP 助手无法处理请求：不是有效的 UTF-8"); }
        object root;
        try { root = Json.Parse(text); }
        catch { return Refused("USB/IP 助手无法处理请求：不是有效的 JSON"); }
        Dictionary<string, object> map = root as Dictionary<string, object>;
        object value;
        List<object> list = map != null && map.Count == 1 && map.TryGetValue("argv", out value) ? value as List<object> : null;
        if (list == null || list.Count == 0 || list.Count > 16) return Refused("USB/IP 助手拒绝该命令：argv 必须是非空字符串数组");
        string[] argv = new string[list.Count];
        for (int i = 0; i < list.Count; i++) {
            string s = list[i] as string;
            if (s == null || s.Length > 64) return Refused("USB/IP 助手拒绝该命令：argv 必须是非空字符串数组");
            argv[i] = s;
        }
        int n = argv.Length, number;
        try {
            if (n == 1 && argv[0] == "cloudwork-status")
                return new Reply { Out = "{\"helper\":true,\"builtin\":true,\"protocol\":2}" };
            if (n == 1 && argv[0] == "state") return new Reply { Out = UsbExport.State() };
            if (n == 2 && argv[0] == "wait-release") {
                UsbExport.Receipt.Wait(argv[1]);
                return new Reply();
            }
            if (n == 1 && argv[0] == "port") return new Reply { Out = UsbImport.Ports() };
            if (n == 3 && argv[0] == "export" && BusId(argv[1]) && (argv[2] == "bind" || argv[2] == "shared")) {
                busid = argv[1]; bind = argv[2] == "bind"; return new Reply();
            }
            if (n == 7 && argv[0] == "--tcp-port" && argv[2] == "attach" && argv[3] == "-r" &&
                    argv[4] == "127.0.0.1" && argv[5] == "-b" && BusId(argv[6]) &&
                    Int32.TryParse(argv[1], NumberStyles.None, CultureInfo.InvariantCulture, out number) && number >= 1024 && number <= 65535)
                return new Reply { Out = UsbImport.Attach(number, argv[6]) };
            if (n == 3 && argv[0] == "detach" && argv[1] == "-p" &&
                    Int32.TryParse(argv[2], NumberStyles.None, CultureInfo.InvariantCulture, out number) && number >= 0 && number <= 255) {
                UsbImport.Detach(number); return new Reply();
            }
        } catch (Exception e) { return new Reply { Code = 1, Err = e.Message }; }
        return Refused("USB/IP 助手拒绝该命令");
    }

    // No shell: CreateProcess on a fixed path, stdin closed, stdout and stderr captured separately.
    internal static ProcResult RunProcess(string exe, string arguments, int timeoutMs, bool killOnTimeout, string workingDir) {
        ProcResult result = new ProcResult();
        using (Process process = new Process()) {
            ProcessStartInfo psi = new ProcessStartInfo(exe, arguments);
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardInput = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            psi.StandardOutputEncoding = new UTF8Encoding(false);
            psi.StandardErrorEncoding = new UTF8Encoding(false);
            string dir = workingDir ?? Path.GetDirectoryName(exe);
            if (!string.IsNullOrEmpty(dir)) psi.WorkingDirectory = dir;
            process.StartInfo = psi;
            process.Start();
            process.StandardInput.Close();
            Sink output = new Sink(), error = new Sink();
            Thread a = new Thread(delegate() { output.Pump(process.StandardOutput); });
            Thread b = new Thread(delegate() { error.Pump(process.StandardError); });
            a.IsBackground = b.IsBackground = true;
            a.Start();
            b.Start();
            if (!process.WaitForExit(timeoutMs)) {
                result.TimedOut = true;
                if (killOnTimeout) {
                    KillTree(process.Id);
                    try { process.Kill(); } catch { }
                    process.WaitForExit(5000);
                }
            } else {
                result.Code = process.ExitCode;
            }
            a.Join(5000);
            b.Join(5000);
            result.Out = output.Text;
            result.Err = error.Text;
        }
        return result;
    }

    // The child and everything it started go away together, so nothing survives a timed-out command.
    static void KillTree(int pid) {
        try {
            using (Process killer = new Process()) {
                ProcessStartInfo psi = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "taskkill.exe"), "/PID " + pid.ToString(CultureInfo.InvariantCulture) + " /T /F");
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardInput = true;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                killer.StartInfo = psi;
                killer.Start();
                killer.StandardInput.Close();
                killer.WaitForExit(5000);
            }
        } catch { }
    }

    static ProcResult RunTool(string exe, string arguments, int timeoutMs, bool killOnTimeout, string workingDir) {
        try { return RunProcess(Path.Combine(Environment.SystemDirectory, exe), arguments, timeoutMs, killOnTimeout, workingDir); }
        catch (Exception e) { return new ProcResult { Code = 126, Err = e.Message }; }
    }

    // The sc.exe argument string that points the service at the protected copy. The value of binPath= is one
    // argument: the quoted executable followed by its options.
    internal static string ServiceConfig(bool present, string binPath) {
        return (present ? "config " : "create ") + ServiceName + " binPath= \"" + binPath.Replace("\"", "\\\"") + "\" start= auto DisplayName= \"" + DisplayName + "\"";
    }

    static bool ServiceExists(string name) {
        using (RegistryKey key = Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Services\" + name)) return key != null;
    }

    static string ServiceStatus(string name) {
        if (!ServiceExists(name)) return "missing";
        try { using (ServiceController sc = new ServiceController(name)) return sc.Status.ToString(); }
        catch { return "unknown"; }
    }

    static bool StartService(string name, int timeoutMs, out string error) {
        error = null;
        try {
            using (ServiceController sc = new ServiceController(name)) {
                if (sc.Status == ServiceControllerStatus.Running) return true;
                sc.Start();
                sc.WaitForStatus(ServiceControllerStatus.Running, TimeSpan.FromMilliseconds(timeoutMs));
                return sc.Status == ServiceControllerStatus.Running;
            }
        } catch (Exception e) { error = e.Message; return false; }
    }

    static bool StopService(string name, int timeoutMs, out string error) {
        error = null;
        try {
            using (ServiceController sc = new ServiceController(name)) {
                if (sc.Status == ServiceControllerStatus.Stopped) return true;
                sc.Stop();
                sc.WaitForStatus(ServiceControllerStatus.Stopped, TimeSpan.FromMilliseconds(timeoutMs));
                return sc.Status == ServiceControllerStatus.Stopped;
            }
        } catch (Exception e) { error = e.Message; return false; }
    }

    static bool PipeReachable() {
        try {
            using (NamedPipeClientStream client = new NamedPipeClientStream(".", PipeName, PipeDirection.InOut)) {
                client.Connect(500);
                return true;
            }
        } catch { return false; }
    }

    static bool WaitForPipe(int timeoutMs) {
        Stopwatch clock = Stopwatch.StartNew();
        while (clock.ElapsedMilliseconds < timeoutMs) {
            if (PipeReachable()) return true;
            Thread.Sleep(200);
        }
        return false;
    }
    // ---- Authenticode (reported only; the gate is the pinned SHA-256) ----

    internal sealed class Signature {
        public bool Valid;
        public string Signer = "";
        public string Status = "";
    }

    [StructLayout(LayoutKind.Sequential)]
    struct WINTRUST_FILE_INFO {
        public uint cbStruct;
        public IntPtr pcwszFilePath;
        public IntPtr hFile;
        public IntPtr pgKnownSubject;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct WINTRUST_DATA {
        public uint cbStruct;
        public IntPtr pPolicyCallbackData;
        public IntPtr pSIPClientData;
        public uint dwUIChoice;
        public uint fdwRevocationChecks;
        public uint dwUnionChoice;
        public IntPtr pFile;
        public uint dwStateAction;
        public IntPtr hWVTStateData;
        public IntPtr pwszURLReference;
        public uint dwProvFlags;
        public uint dwUIContext;
        public IntPtr pSignatureSettings;
    }

    // Leading fields only: the certificate chain is an array of CRYPT_PROVIDER_CERT structures.
    [StructLayout(LayoutKind.Sequential)]
    struct CRYPT_PROVIDER_SGNR_HEAD {
        public uint cbStruct;
        public uint sftVerifyAsOfLow;
        public uint sftVerifyAsOfHigh;
        public uint csCertChain;
        public IntPtr pasCertChain;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct CRYPT_PROVIDER_CERT_HEAD {
        public uint cbStruct;
        public IntPtr pCert;
    }

    static readonly Guid VerifyV2 = new Guid("00AAC56B-CD44-11d0-8CC2-00C04FC295EE");

    [DllImport("wintrust.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern uint WinVerifyTrust(IntPtr window, [MarshalAs(UnmanagedType.LPStruct)] Guid action, ref WINTRUST_DATA data);
    [DllImport("wintrust.dll")] static extern IntPtr WTHelperProvDataFromStateData(IntPtr stateData);
    [DllImport("wintrust.dll")] static extern IntPtr WTHelperGetProvSignerFromChain(IntPtr provData, uint signer, [MarshalAs(UnmanagedType.Bool)] bool counterSigner, uint counterSignerIndex);
    [DllImport("crypt32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern uint CertGetNameStringW(IntPtr certContext, uint type, uint flags, IntPtr typePara, StringBuilder name, uint nameLength);

    // No UI, no revocation lookup and no network retrieval: the signature is reported as it stands on this machine.
    internal static Signature VerifyAuthenticode(string path) {
        Signature result = new Signature();
        IntPtr fileInfo = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(WINTRUST_FILE_INFO)));
        IntPtr pathText = Marshal.StringToHGlobalUni(path);
        try {
            WINTRUST_FILE_INFO info = new WINTRUST_FILE_INFO();
            info.cbStruct = (uint)Marshal.SizeOf(typeof(WINTRUST_FILE_INFO));
            info.pcwszFilePath = pathText;
            Marshal.StructureToPtr(info, fileInfo, false);
            WINTRUST_DATA data = new WINTRUST_DATA();
            data.cbStruct = (uint)Marshal.SizeOf(typeof(WINTRUST_DATA));
            data.dwUIChoice = 2;            // WTD_UI_NONE
            data.fdwRevocationChecks = 0;   // WTD_REVOKE_NONE
            data.dwUnionChoice = 1;         // WTD_CHOICE_FILE
            data.pFile = fileInfo;
            data.dwStateAction = 1;         // WTD_STATEACTION_VERIFY
            data.dwProvFlags = 0x1000;      // WTD_CACHE_ONLY_URL_RETRIEVAL
            uint status = WinVerifyTrust(IntPtr.Zero, VerifyV2, ref data);
            if (status == 0) {
                result.Valid = true;
                result.Status = "valid";
                result.Signer = SignerName(data.hWVTStateData);
            } else if (status == 0x800B0100) {
                result.Status = "unsigned";
            } else {
                result.Status = "invalid(0x" + status.ToString("X8", CultureInfo.InvariantCulture) + ")";
            }
            data.dwStateAction = 2;         // WTD_STATEACTION_CLOSE
            WinVerifyTrust(IntPtr.Zero, VerifyV2, ref data);
        } catch (Exception e) {
            result.Valid = false;
            result.Status = "error:" + e.GetType().Name;
        } finally {
            Marshal.FreeHGlobal(pathText);
            Marshal.FreeHGlobal(fileInfo);
        }
        return result;
    }

    static string SignerName(IntPtr stateData) {
        try {
            IntPtr prov = WTHelperProvDataFromStateData(stateData);
            if (prov == IntPtr.Zero) return "unknown";
            IntPtr signer = WTHelperGetProvSignerFromChain(prov, 0, false, 0);
            if (signer == IntPtr.Zero) return "unknown";
            CRYPT_PROVIDER_SGNR_HEAD chain = (CRYPT_PROVIDER_SGNR_HEAD)Marshal.PtrToStructure(signer, typeof(CRYPT_PROVIDER_SGNR_HEAD));
            if (chain.csCertChain == 0 || chain.pasCertChain == IntPtr.Zero) return "unknown";
            CRYPT_PROVIDER_CERT_HEAD cert = (CRYPT_PROVIDER_CERT_HEAD)Marshal.PtrToStructure(chain.pasCertChain, typeof(CRYPT_PROVIDER_CERT_HEAD));
            if (cert.pCert == IntPtr.Zero) return "unknown";
            StringBuilder name = new StringBuilder(256);
            uint length = CertGetNameStringW(cert.pCert, 4, 0, IntPtr.Zero, name, (uint)name.Capacity);
            return length > 1 ? name.ToString() : "unknown";
        } catch { return "unknown"; }
    }

    internal static string Sha256Hex(Stream stream) {
        using (SHA256 sha = SHA256.Create()) return BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
    }

    // ---- Install result ----

    internal sealed class SetupResult {
        public bool Ok, DryRun, InstalledDrivers, HelperInstalled, VerificationFailed;
        public string HelperStatus = "missing";
        public string FinishedAt = "", UserSid = "";
        public List<Dictionary<string, object>> Files = new List<Dictionary<string, object>>();
        public List<string> Actions = new List<string>(), Notes = new List<string>(), Errors = new List<string>();

        public static SetupResult Failure(string message) {
            SetupResult r = new SetupResult();
            r.Errors.Add(message);
            return r;
        }

        public string ToJson() {
            Dictionary<string, object> installed = new Dictionary<string, object>();
            installed["drivers"] = InstalledDrivers;
            Dictionary<string, object> helper = new Dictionary<string, object>();
            helper["installed"] = HelperInstalled;
            helper["status"] = HelperStatus;
            Dictionary<string, object> map = new Dictionary<string, object>();
            map["ok"] = Ok;
            map["dryRun"] = DryRun;
            map["installed"] = installed;
            map["helper"] = helper;
            map["protectedDir"] = UsbHelper.ProtectedRoot;
            map["userSid"] = UserSid;
            map["files"] = Files;
            map["actions"] = Actions;
            map["notes"] = Notes;
            map["errors"] = Errors;
            map["finishedAt"] = FinishedAt;
            return Json.Write(map, true);
        }
    }

    static void Refresh(SetupResult r) {
        string drivers = Path.Combine(ProtectedRoot, "usbip", "Drivers");
        r.InstalledDrivers = File.Exists(Path.Combine(drivers, "usbip2_ude.inf"))
            && File.Exists(Path.Combine(drivers, "VBoxUSB.inf"));
        r.HelperInstalled = ServiceExists(ServiceName);
        r.HelperStatus = ServiceStatus(ServiceName);
    }

    // Do not let a name collision make install/uninstall stop or replace another product's service.
    static bool IsOwnHelperService() {
        try {
            using (RegistryKey key = Registry.LocalMachine.OpenSubKey("SYSTEM\\CurrentControlSet\\Services\\" + ServiceName)) {
                if (key == null) return false;
                string image = key.GetValue("ImagePath") as string;
                string prefix = "\"" + Path.GetFullPath(Path.Combine(ProtectedRoot, HelperFileName)) + "\" --service --sid ";
                if (image == null || !image.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) return false;
                ParseUserSid(image.Substring(prefix.Length));
                return true;
            }
        } catch { return false; }
    }

    static void PublishCopy(FileStream source,string dest) {
        string temp = dest + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try {
            source.Position = 0;
            string expected = Sha256Hex(source);
            source.Position = 0;
            using (var output = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                source.CopyTo(output);
                output.Flush(true);
            }
            using (var check = File.OpenRead(temp)) {
                if (check.Length != source.Length || Sha256Hex(check) != expected)
                    throw new IOException("USB 暂存文件校验失败：" + Path.GetFileName(dest));
            }
            if (File.Exists(dest)) File.Replace(temp, dest, null);
            else File.Move(temp, dest);
            using (var check = File.OpenRead(dest)) {
                if (check.Length != source.Length || Sha256Hex(check) != expected)
                    throw new IOException("USB 目标文件校验失败：" + Path.GetFileName(dest));
            }
        } finally { if (File.Exists(temp)) File.Delete(temp); }
    }

    static bool CopyHelperImage(FileStream self, SetupResult r) {
        if (self == null) { r.Errors.Add("无法读取正在运行的 USB/IP 助手映像"); return false; }
        string dest = Path.Combine(ProtectedRoot, HelperFileName);
        try {
            if (!PrepareDestination(dest, r)) return false;
            PublishCopy(self, dest);
            return true;
        } catch (Exception e) { r.Errors.Add("无法复制 CloudWorkUsbHelper 到受保护目录：" + e.Message); return false; }
    }

    static string DefaultResultPath() {
        return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "CloudWork", "data", "usbip-setup.json");
    }

    // Written to a uniquely named sibling file and moved into place, so a reader never sees a partial result and
    // two processes never share a temporary file.
    static bool WriteBytesAtomic(string path, byte[] bytes) {
        string temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try {
            string dir = Path.GetDirectoryName(path);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            using (FileStream f = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None)) f.Write(bytes, 0, bytes.Length);
            if (File.Exists(path)) {
                File.Replace(temp, path, null);
            } else {
                File.Move(temp, path);
            }
            return true;
        } catch {
            try { File.Delete(temp); } catch { }
            return false;
        }
    }

    static bool WriteResult(string path, string json) {
        return WriteBytesAtomic(path, Encoding.ASCII.GetBytes(json));
    }

    // The elevated child writes only under the protected root; the interactive user gets read access to the result.
    internal static bool WriteProtectedResult(string path, string json, SecurityIdentifier user) {
        if (!WriteBytesAtomic(path, Encoding.ASCII.GetBytes(json))) return false;
        if (user == null) return true;
        try {
            FileSecurity acl = File.GetAccessControl(path);
            acl.AddAccessRule(new FileSystemAccessRule(user, FileSystemRights.ReadAndExecute, AccessControlType.Allow));
            File.SetAccessControl(path, acl);
        } catch { }
        return true;
    }

    static bool CopyResult(string from, string to) {
        try { return WriteBytesAtomic(to, File.ReadAllBytes(from)); }
        catch { return false; }
    }

    // A failure of the non-elevated parent, or of a run that was already elevated: the caller reads --result.
    static int Fail(string resultPath, string message, int code) {
        SetupResult r = SetupResult.Failure(message);
        try { Refresh(r); } catch { }
        r.FinishedAt = DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", CultureInfo.InvariantCulture);
        WriteResult(resultPath, r.ToJson());
        try { Console.Error.WriteLine(message); } catch { }
        return code;
    }

    static string Tail(string text) {
        text = text.Replace("\r", " ").Replace("\n", " ").Trim();
        return text.Length <= 300 ? text : text.Substring(text.Length - 300);
    }

    static Dictionary<string, object> Entry(string file, string status, string signer, string detail) {
        Dictionary<string, object> entry = new Dictionary<string, object>();
        entry["file"] = file;
        entry["status"] = status;
        if (signer.Length > 0) entry["signer"] = signer;
        if (detail.Length > 0) entry["detail"] = detail;
        return entry;
    }

    // The gate for every vendor file: its SHA-256 must equal the value pinned when this helper was built. The file
    // is held open without write sharing, so the bytes that are hashed are the bytes that are copied afterwards.
    // The Authenticode signature is only reported.
    static bool CheckSource(FileStream input, string path, string name, string kind, SetupResult r) {
        string pinned;
        if (!PinnedHashes.Sha256.TryGetValue(name, out pinned)) {
            r.VerificationFailed = true;
            r.Errors.Add("随包文件不在构建时固定的清单中，拒绝使用：" + name);
            return false;
        }
        string actual = Sha256Hex(input);
        input.Position = 0;
        if (!string.Equals(actual, pinned, StringComparison.Ordinal)) {
            r.VerificationFailed = true;
            r.Errors.Add("随包文件与构建时固定的 SHA-256 不一致，拒绝使用：" + name + "（" + actual + "）");
            return false;
        }
        Signature signature = VerifyAuthenticode(path);
        string extension = Path.GetExtension(path);
        if (kind == "driver" && (string.Equals(extension, ".cat", StringComparison.OrdinalIgnoreCase)
            || string.Equals(extension, ".sys", StringComparison.OrdinalIgnoreCase)) && !signature.Valid) {
            r.VerificationFailed = true;
            r.Errors.Add("随包驱动未通过本机 Authenticode 验证，拒绝注册：" + name + "（" + signature.Status + "）");
            return false;
        }
        Dictionary<string, object> entry = Entry(name, "pinned-sha256", signature.Valid ? signature.Signer : "", signature.Valid ? "" : signature.Status);
        entry["kind"] = kind;
        entry["sha256"] = actual;
        r.Files.Add(entry);
        return true;
    }

    static List<string> SortedNames(IEnumerable<string> keys) {
        List<string> names = new List<string>(keys);
        names.Sort(StringComparer.OrdinalIgnoreCase);
        return names;
    }

    // Dry run: the file is opened, checked against the pinned SHA-256 and closed again; nothing is copied.
    static void VerifyOnly(string source, string name, string kind, SetupResult r) {
        FileStream input = null;
        try {
            input = new FileStream(source, FileMode.Open, FileAccess.Read, FileShare.Read);
            CheckSource(input, source, name, kind, r);
        } catch (Exception e) {
            r.Errors.Add("无法读取随包文件 " + name + "：" + e.Message);
            r.VerificationFailed = true;
        } finally {
            if (input != null) input.Dispose();
        }
    }

    internal static bool CopyDrivers(string driverDir, string destDir, SetupResult r) {
        bool ok = true;
        foreach (string name in SortedNames(PinnedHashes.Driver.Keys)) {
            string source = Path.Combine(driverDir, name);
            FileStream input;
            try { input = new FileStream(source, FileMode.Open, FileAccess.Read, FileShare.Read); }
            catch (Exception e) { r.VerificationFailed = true; r.Errors.Add("无法读取随包驱动文件 " + name + "：" + e.Message); ok = false; continue; }
            try {
                if (!CheckSource(input, source, name, "driver", r)) { ok = false; continue; }
                string dest = Path.Combine(destDir, name);
                if (!PrepareDestination(dest, r)) { ok = false; continue; }
                PublishCopy(input, dest);
            } catch (Exception e) {
                r.Errors.Add("无法复制驱动文件到受保护目录：" + name + "：" + e.Message);
                ok = false;
            } finally {
                input.Dispose();
            }
        }
        return ok;
    }

    // Only stage the export package on explicit local maintenance. Never create,
    // rebind or restart a virtual controller. Receive needs a working pre-existing VHCI.
    [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool SetupCopyOEMInfW(string sourceInf, string sourceMedia, uint sourceMediaType, uint copyStyle,
        StringBuilder destinationInf, int destinationSize, out int requiredSize, out IntPtr destinationComponent);

    static bool StageExportPackage(string driverDir, SetupResult r) {
        StringBuilder destination = new StringBuilder(512);
        int required; IntPtr component;
        if (!SetupCopyOEMInfW(Path.Combine(driverDir, "VBoxUSB.inf"), driverDir, 1, 4,
                destination, destination.Capacity, out required, out component)) {
            r.Errors.Add("无法暂存导出驱动包：" + new Win32Exception(Marshal.GetLastWin32Error()).Message);
            return false;
        }
        r.Actions.Add("已暂存 VBoxUSB 导出包，未创建或修改虚拟控制器");
        return true;
    }

    static void CheckProtectedPaths() {
        foreach (string path in new [] { ProtectedRoot, Path.Combine(ProtectedRoot, "usbip"),
                Path.Combine(ProtectedRoot, "usbip", "Drivers"), Path.Combine(ProtectedRoot, "logs") }) {
            try {
                if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
                    throw new IOException("拒绝使用重解析目录：" + path);
            } catch (FileNotFoundException) {} catch (DirectoryNotFoundException) {}
        }
    }

    // ---- One install at a time, machine-wide ----

    internal static bool TryAcquireInstallMutex(out Mutex mutex, int timeoutMs) {
        mutex = null;
        try {
            MutexSecurity acl = new MutexSecurity();
            acl.AddAccessRule(new MutexAccessRule(WindowsIdentity.GetCurrent().User, MutexRights.FullControl, AccessControlType.Allow));
            acl.AddAccessRule(new MutexAccessRule(new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null), MutexRights.FullControl, AccessControlType.Allow));
            acl.AddAccessRule(new MutexAccessRule(new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null), MutexRights.FullControl, AccessControlType.Allow));
            bool created;
            Mutex candidate = new Mutex(false, InstallMutexName, out created, acl);
            try {
                if (!candidate.WaitOne(timeoutMs)) { candidate.Dispose(); return false; }
            } catch (AbandonedMutexException) { }
            mutex = candidate;
            return true;
        } catch { return false; }
    }

    static void ReleaseInstallMutex(Mutex mutex) {
        if (mutex == null) return;
        try { mutex.ReleaseMutex(); } catch { }
        try { mutex.Dispose(); } catch { }
    }

    // The elevated child announces that the UAC prompt was answered; the parent switches to the long wait.
    static void WriteMarker(string token) {
        Directory.CreateDirectory(ProtectedRoot);
        using (var stream = new FileStream(Path.Combine(ProtectedRoot, "install-" + token + ".started"), FileMode.CreateNew)) {}
    }

    static void CleanStale() {
        try {
            DateTime now = DateTime.UtcNow;
            foreach (string file in Directory.GetFiles(ProtectedRoot, "usbip-setup-*.json")) {
                try { if (File.GetLastWriteTimeUtc(file) < now.AddDays(-1)) File.Delete(file); } catch { }
            }
            foreach (string file in Directory.GetFiles(ProtectedRoot, "install-*.started")) {
                try { if (File.GetLastWriteTimeUtc(file) < now.AddHours(-1)) File.Delete(file); } catch { }
            }
        } catch { }
    }
    // ---- --install ----

    static int Install(string[] args) {
        Options o = new Options(); string error;
        if (!ParseOptions(args, o, out error) || !Only(o, true, true, true, false, false, false, true, true, out error)) { Console.Error.WriteLine(error); return 2; }
        string appDir = Path.GetFullPath(o.App ?? SelfDir);
        string resultPath = o.Result != null ? Path.GetFullPath(o.Result) : DefaultResultPath();
        if (o.DryRun && o.Token != null) { Console.Error.WriteLine("--dry-run 不接受 --token"); return 2; }
        if (o.DryRun) return DryRun(o, appDir, resultPath);   // only reads: no elevation, no lock

        bool child = o.Token != null;
        // The image that becomes the service is this running one. Holding it without write sharing from the
        // start means nobody can swap it between the launch and the copy, not even between parent and child.
        FileStream self;
        try { self = new FileStream(SelfPath, FileMode.Open, FileAccess.Read, FileShare.Read); }
        catch (Exception e) {
            if (child) { try { Console.Error.WriteLine("无法锁定助手自身：" + e.Message); } catch { } return 1; }
            return Fail(resultPath, "无法锁定助手自身：" + e.Message, 1);
        }
        Mutex mutex = null;
        if (!child) {
            if (!TryAcquireInstallMutex(out mutex, 0)) return Fail(resultPath, "另一个 USB/IP 安装正在进行（Global\\CloudWorkUsbHelper.Install），请稍后再试。", 7);
            if (!IsElevated()) return Relaunch(o, appDir, resultPath, mutex);
        }
        return RunInstall(o, appDir, resultPath, self, mutex);
    }

    static int DryRun(Options o, string appDir, string resultPath) {
        SetupResult r = new SetupResult();
        r.DryRun = true;
        try {
            SecurityIdentifier user = ResolveInteractiveUser();
            if (o.UserSid != null && !string.Equals(o.UserSid, user.Value, StringComparison.OrdinalIgnoreCase)) r.Errors.Add("--user-sid 与交互用户不一致");
            else InstallSteps(o, appDir, null, user, r);
        } catch (Exception e) {
            r.Errors.Add("安装助手异常：" + e.Message);
        }
        try { Refresh(r); } catch { }
        r.FinishedAt = DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", CultureInfo.InvariantCulture);
        r.Ok = r.Errors.Count == 0;
        string json = r.ToJson();
        if (!WriteResult(resultPath, json)) {
            try { Console.Error.WriteLine("无法写入结果文件：" + resultPath); } catch { }
            return 5;
        }
        try { Console.WriteLine(json); } catch { }
        return r.Ok ? 0 : 1;
    }

    // The parent waits for the UAC prompt for a bounded time. Once the child reports that it has started, the
    // parent keeps waiting for the install itself (up to 20 minutes) and then copies the child's result, which the
    // child wrote under the protected root, to --result.
    static int Relaunch(Options o, string appDir, string resultPath, Mutex mutex) {
        string token = Guid.NewGuid().ToString("N");
        string marker = Path.Combine(ProtectedRoot, "install-" + token + ".started");
        string childResult = Path.Combine(ProtectedRoot, "usbip-setup-" + token + ".json");
        List<string> child = new List<string> { "--install", "--app", appDir, "--result", resultPath, "--token", token };
        if (o.UserSid != null) { child.Add("--user-sid"); child.Add(o.UserSid); }
        int code;
        try {
            ProcessStartInfo psi = new ProcessStartInfo(SelfPath, JoinArguments(child.ToArray()));
            psi.UseShellExecute = true;
            psi.Verb = "runas";
            psi.WindowStyle = ProcessWindowStyle.Hidden;
            using (Process process = Process.Start(psi)) {
                Stopwatch clock = Stopwatch.StartNew();
                long startedAt = -1;
                while (!process.WaitForExit(250)) {
                    long now = clock.ElapsedMilliseconds;
                    if (startedAt >= 0) {
                        if (now - startedAt > InstallWaitMs)
                            return Fail(resultPath, "安装助手已获得管理员授权，但 20 分钟内未完成，安装仍在后台进行；可稍后在面板中查看。", 8);
                        continue;
                    }
                    if (File.Exists(marker)) {
                        startedAt = now;
                        ReleaseInstallMutex(mutex);
                        mutex = null;   // the child takes the lock over from here
                        continue;
                    }
                    if (now > ElevationWaitMs) {
                        ReleaseInstallMutex(mutex);
                        mutex = null;
                        return Fail(resultPath, "未获得管理员授权：无人响应管理员授权提示（UAC），安装步骤未执行。可稍后在面板中重新安装 USB/IP 组件。", 6);
                    }
                }
                code = process.ExitCode;
            }
        } catch (Win32Exception e) {
            bool declined = e.NativeErrorCode == 1223;
            return Fail(resultPath, declined ? "未获得管理员授权（UAC 提示被拒绝），未执行任何更改。" : "无法以管理员身份重新启动安装助手：" + e.Message, declined ? 3 : 4);
        } finally {
            ReleaseInstallMutex(mutex);
        }
        if (code == 7) return Fail(resultPath, "另一个 USB/IP 安装正在进行（Global\\CloudWorkUsbHelper.Install），请稍后再试。", 7);
        if (File.Exists(childResult) && CopyResult(childResult, resultPath)) return code;
        return Fail(resultPath, "提升后的安装助手未写出结果（退出码 " + code + "）。", code == 0 ? 5 : code);
    }

    // Elevated, in this process. Nothing is written to a path the caller chose: the result goes under the
    // protected root, and only a run without a parent copies it to --result.
    static int RunInstall(Options o, string appDir, string resultPath, FileStream self, Mutex mutex) {
        bool child = o.Token != null;
        string resultInRoot = Path.Combine(ProtectedRoot, "usbip-setup-" + (child ? o.Token : "local") + ".json");
        SetupResult r = new SetupResult();
        SecurityIdentifier user = null;
        CheckProtectedPaths();
        try {
            user = ResolveInteractiveUser();
            if (child) WriteMarker(o.Token);
            if (mutex == null && !TryAcquireInstallMutex(out mutex, MutexWaitMs)) {
                if (child) { try { Console.Error.WriteLine("另一个 USB/IP 安装正在进行"); } catch { } return 7; }
                return Fail(resultPath, "另一个 USB/IP 安装正在进行（Global\\CloudWorkUsbHelper.Install），请稍后再试。", 7);
            }
            CleanStale();
            if (o.UserSid != null && !string.Equals(o.UserSid, user.Value, StringComparison.OrdinalIgnoreCase)) r.Errors.Add("--user-sid 与交互用户不一致");
            else InstallSteps(o, appDir, self, user, r);
        } catch (Exception e) {
            r.Errors.Add("安装助手异常：" + e.Message);
        }
        try { Refresh(r); } catch { }
        r.FinishedAt = DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", CultureInfo.InvariantCulture);
        bool ready = r.InstalledDrivers && r.HelperInstalled && r.HelperStatus == "Running";
        r.Ok = r.Errors.Count == 0 && ready;
        string json = r.ToJson();
        if (!WriteProtectedResult(resultInRoot, json, user)) {
            try { Console.Error.WriteLine("无法写入受保护目录中的结果文件：" + resultInRoot); } catch { }
            if (!child) return 5;
        }
        if (!child) {
            if (!CopyResult(resultInRoot, resultPath)) return Fail(resultPath, "无法写入结果文件：" + resultPath, 5);
            try { Console.WriteLine(json); } catch { }
        }
        return r.Ok ? 0 : 1;
    }

    static void InstallSteps(Options o, string appDir, FileStream self, SecurityIdentifier user, SetupResult r) {
        bool dry = o.DryRun;
        string driverDir = Path.Combine(appDir, "usbip", "Drivers");
        r.UserSid = user.Value;
        List<string> driverNames = SortedNames(PinnedHashes.Driver.Keys);
        bool complete = true;
        foreach (string name in driverNames) {
            if (!File.Exists(Path.Combine(driverDir, name))) { r.Errors.Add("缺少随包驱动文件：" + Path.Combine(driverDir, name)); complete = false; }
        }
        if (!complete) { r.Actions.Add("随包驱动文件不完整，未执行安装步骤"); return; }
        if (dry) {
            if (Directory.Exists(ProtectedRoot) && InsecureAcl(ProtectedRoot, true)) r.Errors.Add("受保护目录可被非管理员写入，拒绝使用：" + ProtectedRoot);
            foreach (string name in driverNames) VerifyOnly(Path.Combine(driverDir, name), name, "driver", r);
            return;
        }
        // Validate everything before interrupting an existing service.
        foreach (string name in driverNames) VerifyOnly(Path.Combine(driverDir, name), name, "driver", r);
        if (r.VerificationFailed) return;
        r.Files.Clear();
        if (!EnsureProtectedRoot(r)) { r.Actions.Add("受保护目录不可用，未执行安装步骤"); return; }
        string protectedDrivers = Path.Combine(ProtectedRoot, "usbip", "Drivers");
        if (ServiceExists(ServiceName) && !IsOwnHelperService()) { r.Errors.Add("同名服务不属于 CloudWork"); return; }
        if (!CopyDrivers(driverDir, protectedDrivers, r) || !StageExportPackage(protectedDrivers, r)) return;
        // Stop only after verifying and staging the payload, immediately before atomic image replacement.
        bool exists = ServiceExists(ServiceName);
        if (exists) {
            if (!IsOwnHelperService()) { r.Errors.Add("检测到同名但非 CloudWork 助手服务，拒绝覆盖"); return; }
            string stopError;
            if (!StopService(ServiceName, 15000, out stopError)) { r.Errors.Add("无法停止 CloudWorkUsbHelper 服务，未替换服务程序：" + stopError); return; }
        }
        r.Actions.Add(exists ? "先停止 CloudWorkUsbHelper 服务，再复制并重启" : "创建并启动 CloudWorkUsbHelper 服务");
        if (!CopyHelperImage(self, r)) { RestoreAfterAbort(exists, r); return; }
        string binPath = "\"" + Path.Combine(ProtectedRoot, HelperFileName) + "\" --service --sid " + user.Value;
        for (int attempt = 0; ; attempt++) {
            bool present = ServiceExists(ServiceName);
            ProcResult run = RunTool("sc.exe", ServiceConfig(present, binPath), 30000, true, null);
            if (run.Code == 0) break;
            if ((run.Code == 1072 || run.Code == 1078) && attempt < 15) { Thread.Sleep(1000); continue; }
            r.Errors.Add("无法" + (present ? "配置" : "创建") + " CloudWorkUsbHelper 服务，sc 退出码 " + run.Code + "：" + Tail(run.Out + run.Err)); break;
        }
        RunTool("sc.exe", "description " + ServiceName + " \"CloudWork USB/IP 特权助手\"", 30000, true, null);
        string helperError;
        if (!StartService(ServiceName, 30000, out helperError)) r.Errors.Add("无法启动 CloudWorkUsbHelper 服务：" + helperError);
        else if (!WaitForPipe(10000)) r.Errors.Add("CloudWorkUsbHelper 服务已启动，但管道 " + PipeName + " 未就绪");
    }

    // Staging aborted after we had already stopped a running service: bring the previous image back so USB/IP
    // does not stay dead until the next reboot. The service binary has not been replaced at this point.
    static void RestoreAfterAbort(bool existed, SetupResult r) {
        if (!existed) return;
        string err;
        if (!StartService(ServiceName, 30000, out err))
            r.Notes.Add("升级未完成且旧助手服务未能自动恢复；请重启电脑或稍后重新运行安装：" + err);
        else r.Notes.Add("升级未完成，旧助手服务已恢复运行。");
    }

    // ---- --uninstall ----

    static int Uninstall(string[] args) {
        Options o = new Options(); string error;
        if (!ParseOptions(args, o, out error) || !Only(o, false, false, false, false, false, false, false, false, out error)) { Console.Error.WriteLine(error); return 2; }
        if (!IsElevated()) return RelaunchPlain(args);
        Mutex mutex;
        if (!TryAcquireInstallMutex(out mutex, 0)) return 7;
        try { CheckProtectedPaths(); return RemoveComponent(); }
        finally { ReleaseInstallMutex(mutex); }
    }

    static int RemoveComponent() {
        if (ServiceExists(ServiceName)) {
            if (!IsOwnHelperService()) return 1;
            string error;
            if (!StopService(ServiceName, 15000, out error)) return 1;
            ProcResult run = RunTool("sc.exe", "delete " + ServiceName, 30000, true, null);
            if (run.Code != 0 && run.Code != 1072) return 1;
        }
        if (!Directory.Exists(ProtectedRoot)) return 0;
        string usb = Path.Combine(ProtectedRoot, "usbip");
        string drivers = Path.Combine(usb, "Drivers");
        // Never enumerate-and-delete a directory: foreign files and diagnostic logs stay.
        if (Directory.Exists(drivers)) foreach (string name in PinnedHashes.Driver.Keys) {
            string file = Path.Combine(drivers, name);
            if (!File.Exists(file)) continue;
            if ((File.GetAttributes(file) & FileAttributes.ReparsePoint) != 0) continue;
            using (var input=File.OpenRead(file))
                if (Sha256Hex(input) != PinnedHashes.Driver[name]) continue;
            File.Delete(file);
        }
        File.Delete(Path.Combine(ProtectedRoot, HelperFileName));
        foreach (string dir in new [] { drivers, usb, Path.Combine(ProtectedRoot,"logs"), ProtectedRoot }) {
            if (Directory.Exists(dir) && Directory.GetFileSystemEntries(dir).Length==0) Directory.Delete(dir);
        }
        return 0;
    }

    static int RelaunchPlain(string[] args) {
        try {
            ProcessStartInfo psi = new ProcessStartInfo(SelfPath, JoinArguments(args));
            psi.UseShellExecute = true;
            psi.Verb = "runas";
            psi.WindowStyle = ProcessWindowStyle.Hidden;
            using (Process process = Process.Start(psi)) {
                if (!process.WaitForExit(ElevationWaitMs)) { Console.Error.WriteLine("未获得管理员授权：无人响应管理员授权提示（UAC），未执行卸载步骤。"); return 6; }
                return process.ExitCode;
            }
        } catch (Win32Exception e) {
            Console.Error.WriteLine(e.NativeErrorCode == 1223 ? "未获得管理员授权（UAC 提示被拒绝），未执行任何更改。" : "无法以管理员身份重新启动：" + e.Message);
            return e.NativeErrorCode == 1223 ? 3 : 4;
        }
    }

    // ---- --service and --console ----

    static int Service(string[] args) {
        Options o = new Options(); string error;
        if (!ParseOptions(args, o, out error) || !Only(o, false, false, false, true, false, false, false, false, out error)) { Console.Error.WriteLine(error); return 2; }
        if (o.Sid == null) { Console.Error.WriteLine("--service 需要 --sid <sid>"); return 2; }
        SecurityIdentifier user;
        try { user = ParseUserSid(o.Sid); } catch (Exception e) { Console.Error.WriteLine("无效的 --sid：" + e.Message); return 2; }
        // The binaries always come from the service executable's own directory; --bin-dir is refused here.
        ServiceBase.Run(new ServiceBase[] { new HelperService(user, Path.Combine(SelfDir, "usbip")) });
        return 0;
    }

    static int ConsoleMode(string[] args) {
        Options o = new Options(); string error;
        if (!ParseOptions(args, o, out error) || !Only(o, false, false, false, true, true, true, false, false, out error)) { Console.Error.WriteLine(error); return 2; }
        if (o.Sid == null) { Console.Error.WriteLine("--console 需要 --sid <sid>"); return 2; }
        SecurityIdentifier user;
        try { user = ParseUserSid(o.Sid); } catch (Exception e) { Console.Error.WriteLine("无效的 --sid：" + e.Message); return 2; }
        string pipeName = o.PipeName ?? PipeName;
        if (!PipeNamePattern.IsMatch(pipeName)) { Console.Error.WriteLine("无效的 --pipe-name"); return 2; }
        try { Console.OutputEncoding = new UTF8Encoding(false); } catch { }
        string binDir = o.BinDir != null ? Path.GetFullPath(o.BinDir) : Path.Combine(SelfDir, "usbip");
        PipeServer server = new PipeServer(user, binDir, pipeName);
        try {
            server.Open();
        } catch (Exception e) {
            Console.Error.WriteLine("无法提供管道 " + pipeName + "：" + e.Message);
            return 1;
        }
        Console.CancelKeyPress += delegate(object sender, ConsoleCancelEventArgs e) { e.Cancel = true; server.Stop();  };
        Console.WriteLine("CloudWorkUsbHelper 控制台：管道 \\\\.\\pipe\\" + pipeName + "，二进制目录 " + binDir + "，用户 " + user.Value);
        server.Run();
        
        return 0;
    }
}
