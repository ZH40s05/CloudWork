// CloudWork USB/IP import adapter for usbip-win2 v0.9.8.1 (BSD-2-Clause).
// Direct signed VHCI DeviceIoControl calls; no usbip.exe or child process.
// C# 5 / .NET Framework 4.8.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Globalization;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

public static class UsbImport
{
    const string Host = "127.0.0.1";
    const int Unknown = 0x22, ReadWrite = 3, Buffered = 0;
    const int IoctlAttachOnce = (Unknown << 16) | (ReadWrite << 14) | (0x806 << 2) | Buffered;
    const int IoctlDetach = (Unknown << 16) | (ReadWrite << 14) | (0x801 << 2) | Buffered;
    const int IoctlList = (Unknown << 16) | (ReadWrite << 14) | (0x802 << 2) | Buffered;
    const int ImportOffset = 4, DeviceSize = 1132, AttachSize = 1124, MaxDevices = 1024;
    static readonly object Gate = new object();
    static readonly Dictionary<int, Device> Owned = new Dictionary<int, Device>();
    static IController controller = new NativeController();
    internal sealed class Device { internal int Slot; internal string BusId, Service, Host; }
    internal interface IController { int Attach(int tcpPort, string busid); IList<Device> List(); void Detach(int slot); }

    public static string Attach(int tcpPort, string busid)
    {
        if (tcpPort < 1 || tcpPort > 65535) throw new ArgumentOutOfRangeException("tcpPort");
        ValidateBusId(busid);
        lock (Gate)
        {
            string service = tcpPort.ToString(CultureInfo.InvariantCulture);
            IList<Device> before = controller.List();
            if (before.Any(d => Same(d, Host, service, busid))) throw new InvalidOperationException("同一回环 USB/IP 端点已存在，拒绝重复 attach");
            // Closing the relay can unplug a --once device before the manager calls detach.
            // Forget only vacant slots, before the driver can reuse one for this attach.
            foreach (int old in Owned.Keys.ToArray())
                if (!before.Any(d => d.Slot == old)) Owned.Remove(old);
            int slot = controller.Attach(tcpPort, busid);
            if (slot < 1) throw new InvalidOperationException("usbip-win2 返回了无效 VHCI slot");
            if (Owned.ContainsKey(slot)) throw new InvalidOperationException("slot 已由本 helper 持有");
            // The native attach already happened. Track only the exact requested
            // endpoint; Detach verifies it again before touching the slot.
            Owned.Add(slot, new Device { Slot = slot, Host = Host, Service = service, BusId = busid });
            try {
                Device current = controller.List().FirstOrDefault(d => d.Slot == slot);
                if (!Same(current, Host, service, busid)) throw new InvalidOperationException("无法确认新建 slot 的精确端点归属");
            } catch (Exception verificationError) {
                // Native cleanup is necessary even when verification fails.
                // Preserve the verification exception without hiding cleanup failure.
                try { Detach(slot); } catch (Exception cleanupError) {
                    throw new InvalidOperationException("Attach 验证失败：" + verificationError.Message +
                        "；精确端点清理失败：" + cleanupError.Message, new AggregateException(verificationError, cleanupError));
                }
                throw;
            }
            return slot.ToString(CultureInfo.InvariantCulture);
        }
    }

    public static string Ports() { lock (Gate) return FormatPorts(controller.List()); }

    public static void Detach(int slot)
    {
        if (slot < 1) throw new ArgumentOutOfRangeException("slot");
        lock (Gate)
        {
            Device lease;
            if (!Owned.TryGetValue(slot, out lease)) throw new InvalidOperationException("拒绝 detach：slot 不是当前 helper 创建的租约");
            Device now = controller.List().FirstOrDefault(d => d.Slot == slot);
            if (now == null) { Owned.Remove(slot); return; }
            if (!Same(now, lease.Host, lease.Service, lease.BusId)) throw new InvalidOperationException("拒绝 detach：slot 端点与本 helper 租约不精确匹配");
            try { controller.Detach(slot); }
            catch (Win32Exception ex)
            {
                // VHCI can lose a --once device between List and PLUGOUT_HARDWARE.
                // Never retry by slot: it may already belong to another endpoint.
                const int ErrorDeviceNotConnected = 1167;
                if (ex.NativeErrorCode != ErrorDeviceNotConnected || controller.List().Any(d => d.Slot == slot)) throw;
            }
            Owned.Remove(slot);
        }
    }

    static bool Same(Device d, string host, string service, string busid)
    {
        return d != null && d.Slot > 0 && String.Equals(d.Host, host, StringComparison.Ordinal) && String.Equals(d.Service, service, StringComparison.Ordinal) && String.Equals(d.BusId, busid, StringComparison.Ordinal);
    }
    static void ValidateBusId(string s)
    {
        Match m = Regex.Match(s ?? String.Empty, "^[0-9]+-[0-9]+([.][0-9]+)*$", RegexOptions.CultureInvariant);
        if (String.IsNullOrEmpty(s) || s.Length > 31 || !m.Success || m.Length != s.Length) throw new ArgumentException("无效 USB/IP busid", "busid");
    }
    static string FormatPorts(IList<Device> devices)
    {
        StringBuilder b = new StringBuilder();
        foreach (Device d in devices.OrderBy(x => x.Slot)) { b.Append("Port ").Append(d.Slot.ToString(CultureInfo.InvariantCulture)).AppendLine(":"); b.Append("    ").AppendLine("-> usbip://" + d.Host + ":" + d.Service + "/" + d.BusId); }
        return b.ToString();
    }
    internal static void SetControllerForTests(IController c) { lock (Gate) { Owned.Clear(); controller = c; } }
    internal static void ResetControllerForTests() { lock (Gate) { Owned.Clear(); controller = new NativeController(); } }

    sealed class NativeController : IController
    {
        static readonly Guid InterfaceGuid = new Guid("B4030C06-DC5F-4FCC-87EB-E5515A0935C0");
        public int Attach(int tcpPort, string busid)
        {
            byte[] req = new byte[AttachSize]; PutUInt32(req, 0, AttachSize);
            PutAscii(req, 12, 32, busid); PutAscii(req, 44, 32, tcpPort.ToString(CultureInfo.InvariantCulture)); PutAscii(req, 76, 1025, Host);
            byte[] result = new byte[8];
            using (SafeFileHandle h = OpenController()) { uint n; if (!DeviceIoControl(h, IoctlAttachOnce, req, (uint)req.Length, result, (uint)result.Length, out n, IntPtr.Zero)) throw Error("VHCI PLUGIN_HARDWARE_ONCE"); if (n != 8) throw new InvalidOperationException("usbip-win2 attach 响应长度无效"); int slot = BitConverter.ToInt32(result, 4); if (slot < 1) throw new InvalidOperationException("usbip-win2 attach slot 无效"); return slot; }
        }
        public IList<Device> List()
        {
            // GET_IMPORTED_DEVICES.size includes one entry, even for an empty response.
            byte[] input = new byte[4]; PutUInt32(input, 0, ImportOffset + DeviceSize);
            using (SafeFileHandle h = OpenController())
            {
                for (int entries = 4; entries <= MaxDevices; entries *= 2)
                {
                    byte[] output = new byte[ImportOffset + entries * DeviceSize]; uint n;
                    if (DeviceIoControl(h, IoctlList, input, 4, output, (uint)output.Length, out n, IntPtr.Zero))
                    {
                        if (n < ImportOffset || n > output.Length || (n - ImportOffset) % DeviceSize != 0) throw new InvalidOperationException("usbip-win2 GET_IMPORTED_DEVICES 长度无效");
                        int count = (int)((n - ImportOffset) / DeviceSize); List<Device> rows = new List<Device>(count);
                        for (int i = 0; i < count; i++) { int p = ImportOffset + i * DeviceSize; rows.Add(new Device { Slot = BitConverter.ToInt32(output, p), BusId = GetAscii(output, p + 8, 32), Service = GetAscii(output, p + 40, 32), Host = GetAscii(output, p + 72, 1025) }); }
                        return rows;
                    }
                    int e = Marshal.GetLastWin32Error(); if (e != 122) throw new Win32Exception(e, "VHCI GET_IMPORTED_DEVICES 失败 (Win32 " + e + ")");
                }
            }
            throw new InvalidOperationException("usbip-win2 imported-device 数量超过安全上限");
        }
        public void Detach(int slot)
        {
            byte[] req = new byte[8]; PutUInt32(req, 0, 8); Buffer.BlockCopy(BitConverter.GetBytes(slot), 0, req, 4, 4);
            using (SafeFileHandle h = OpenController()) { uint n; if (!DeviceIoControl(h, IoctlDetach, req, 8, null, 0, out n, IntPtr.Zero)) throw Error("VHCI PLUGOUT_HARDWARE"); }
        }
        static SafeFileHandle OpenController()
        {
            Guid guid = InterfaceGuid; uint chars, cr = CM_Get_Device_Interface_List_SizeW(out chars, ref guid, null, 0);
            if (cr != 0 || chars < 2) throw new InvalidOperationException("未找到 usbip-win2 VHCI 接口 (CM error " + cr + ")");
            // MULTI_SZ: StringBuilder marshaling truncates at the first NUL.
            char[] paths = new char[chars]; cr = CM_Get_Device_Interface_ListW(ref guid, null, paths, chars, 0);
            if (cr != 0) throw new InvalidOperationException("读取 VHCI 接口失败 (CM error " + cr + ")");
            string[] found = new string(paths).Split(new char[] { '\0' }, StringSplitOptions.RemoveEmptyEntries);
            if (found.Length != 1) throw new InvalidOperationException("usbip-win2 VHCI 接口数量不是 1");
            SafeFileHandle h = CreateFileW(found[0], 0xC0000000, 3, IntPtr.Zero, 3, 0x80, IntPtr.Zero);
            if (h.IsInvalid) { int e = Marshal.GetLastWin32Error(); h.Dispose(); throw new Win32Exception(e, "打开 usbip-win2 VHCI 接口失败"); } return h;
        }
        static void PutAscii(byte[] a, int off, int cap, string s) { byte[] v = Encoding.ASCII.GetBytes(s); if (v.Length >= cap) throw new ArgumentException("VHCI 字段过长"); Buffer.BlockCopy(v, 0, a, off, v.Length); }
        static string GetAscii(byte[] a, int off, int cap) { int n = 0; while (n < cap && a[off + n] != 0) n++; return Encoding.ASCII.GetString(a, off, n); }
        static void PutUInt32(byte[] a, int off, int n) { Buffer.BlockCopy(BitConverter.GetBytes(n), 0, a, off, 4); }
        static Exception Error(string what) { int e = Marshal.GetLastWin32Error(); return new Win32Exception(e, what + " 失败 (Win32 " + e + ")"); }
        [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode, EntryPoint = "CM_Get_Device_Interface_List_SizeW")] static extern uint CM_Get_Device_Interface_List_SizeW(out uint n, ref Guid g, string id, uint flags);
        [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode, EntryPoint = "CM_Get_Device_Interface_ListW")] static extern uint CM_Get_Device_Interface_ListW(ref Guid g, string id, [Out] char[] b, uint n, uint flags);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "CreateFileW")] static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
        [DllImport("kernel32.dll", SetLastError = true)] static extern bool DeviceIoControl(SafeFileHandle h, int code, byte[] input, uint inputSize, byte[] output, uint outputSize, out uint returned, IntPtr overlapped);
    }
}
