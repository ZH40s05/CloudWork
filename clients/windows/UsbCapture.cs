// SPDX-License-Identifier: GPL-3.0-only
// VBoxUSBMon ABI: usbipd-win 5.3.0, Interop/VBoxUsbMon.cs.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

// Only the protected LocalSystem service loads drivers. No path or command comes from the pipe.
internal sealed class UsbCaptureDrivers : IDisposable
{
    static readonly object Gate = new object();
    static int users;
    static bool disableStub, createdMonitor, startedMonitor;
    bool disposed;

    static void Sc(string args)
    {
        string system = Environment.SystemDirectory;
        var result = UsbHelper.RunProcess(Path.Combine(system, "sc.exe"), args, 5000, true, system);
        if (result.TimedOut || result.Code != 0)
            throw new InvalidOperationException("USB driver service: " + result.Code + " " + result.Out + result.Err);
    }

    static void CheckImage(string file, string name)
    {
        using (var sha = SHA256.Create())
        using (var input = File.OpenRead(file))
        {
            string digest = BitConverter.ToString(sha.ComputeHash(input)).Replace("-", "");
            if (!String.Equals(digest, PinnedHashes.Driver[name], StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("USB driver mismatch: " + name);
        }
    }

    static RegistryKey Service(string name)
    {
        return Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Services\" + name);
    }

    static void Start()
    {
        // With a staged INF the PnP service may not exist until the first capture.
        using (var stub = Service("VBoxUSB"))
        {
            if (stub != null && (int)stub.GetValue("Start") == 4)
            {
                string image = (string)stub.GetValue("ImagePath");
                if (!String.Equals(image, @"System32\Drivers\VBoxUSB.sys", StringComparison.OrdinalIgnoreCase) &&
                    !String.Equals(image, @"\SystemRoot\System32\Drivers\VBoxUSB.sys", StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("Unexpected VBoxUSB service path: " + image);
                CheckImage(Path.Combine(Environment.SystemDirectory, @"Drivers\VBoxUSB.sys"), "VBoxUSB.sys");
                Sc("config VBoxUSB start= demand");
                disableStub = true;
            }
        }
        using (var monitor = Service("VBoxUSBMon"))
        {
            if (monitor == null)
            {
                string path = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
                                           @"CloudWork\usbip\Drivers\VBoxUSBMon.sys");
                CheckImage(path, "VBoxUSBMon.sys");
                Sc("create VBoxUSBMon type= kernel start= demand binPath= " + (char)34 + path + (char)34);
                createdMonitor = true;
            }
            else
            {
                string path = ((string)monitor.GetValue("ImagePath")).Trim('"');
                if (path.StartsWith(@"\??\")) path = path.Substring(4);
                if (!Path.IsPathRooted(path) || !path.StartsWith(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles) + @"\", StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("Unexpected VBoxUSBMon service path");
                CheckImage(path, "VBoxUSBMon.sys");
                using (var service = new System.ServiceProcess.ServiceController("VBoxUSBMon"))
                    if (service.Status == System.ServiceProcess.ServiceControllerStatus.Running) return;
            }
        }
        Sc("start VBoxUSBMon");
        startedMonitor = true;
    }

    static void Restore()
    {
        try
        {
            try { if (startedMonitor) Sc("stop VBoxUSBMon"); }
            finally { if (createdMonitor) Sc("delete VBoxUSBMon"); }
        }
        finally
        {
            try { if (disableStub) Sc("config VBoxUSB start= disabled"); }
            finally { startedMonitor = createdMonitor = disableStub = false; }
        }
    }

    internal static UsbCaptureDrivers Acquire()
    {
        lock (Gate)
        {
            if (users == 0)
            {
                try { Start(); }
                catch { Restore(); throw; }
            }
            ++users;
            return new UsbCaptureDrivers();
        }
    }

    private UsbCaptureDrivers() {}
    public void Dispose()
    {
        lock (Gate)
        {
            if (disposed) return;
            disposed = true;
            if (--users == 0) Restore();
        }
    }
}

public static partial class UsbExport
{
    static readonly Guid NativeUsb = new Guid("A5DCBF10-6530-11D2-901F-00C04FB951ED");
    // Named pipes have no TCP half-close. Keep a bounded receipt so a second pipe
    // can confirm cleanup even when it connects after the export thread exits.
    internal sealed class Receipt : IDisposable
    {
        static readonly Dictionary<string, Receipt> ById = new Dictionary<string, Receipt>();
        static readonly Queue<string> Finished = new Queue<string>();
        static readonly HashSet<string> Active = new HashSet<string>();
        internal readonly string Id = Guid.NewGuid().ToString("N");
        readonly string busid;
        bool done;
        internal string Error;
        string originalId;

        internal void Prepare(bool bind)
        {
            Dev device = Unique(busid);
            if (device == null) throw new InvalidOperationException("USB device missing, unsafe or ambiguous");
            if (!bind && !device.Stub) throw new InvalidOperationException("USB device not shared (bind:false)");
            originalId = device.Id;
        }

        internal bool Matches(string id) { return id == originalId; }

        internal Receipt(string busid)
        {
            this.busid = busid;
            lock (ById)
            {
                if (!Active.Add(busid)) throw new InvalidOperationException("USB export already active");
                ById.Add(Id, this);
            }
        }

        internal static bool Busy(string busid) { lock (ById) return Active.Contains(busid); }

        public void Dispose()
        {
            lock (ById)
            {
                if (done) return;
                Active.Remove(busid);
                done = true;
                Finished.Enqueue(Id);
                if (Finished.Count > 64) ById.Remove(Finished.Dequeue());
                Monitor.PulseAll(ById);
            }
        }

        internal static void Wait(string id)
        {
            lock (ById)
            {
                Receipt item;
                if (!ById.TryGetValue(id, out item)) throw new InvalidOperationException("Unknown USB export receipt");
                var clock = System.Diagnostics.Stopwatch.StartNew();
                while (!item.done)
                {
                    int left = 12000 - (int)clock.ElapsedMilliseconds;
                    if (left <= 0) throw new TimeoutException("USB capture cleanup timeout");
                    Monitor.Wait(ById, left);
                }
                if (item.Error != null) throw new InvalidOperationException(item.Error);
            }
        }
    }

    [DllImport("cfgmgr32.dll")]
    static extern uint CM_Get_Child(out uint child, uint node, uint flags);
    [DllImport("cfgmgr32.dll")]
    static extern uint CM_Get_Sibling(out uint sibling, uint node, uint flags);
    [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode)]
    static extern uint CM_Get_DevNode_Registry_PropertyW(uint node, uint property, out uint type,
                                                          StringBuilder service, ref uint size, uint flags);

    internal static bool AllowedFunction(string service)
    {
        return String.Equals(service, "usbser", StringComparison.OrdinalIgnoreCase) ||
               String.Equals(service, "winusb", StringComparison.OrdinalIgnoreCase) ||
               String.Equals(service, "silabser", StringComparison.OrdinalIgnoreCase) ||
               String.Equals(service, "ch341ser_a64", StringComparison.OrdinalIgnoreCase) ||
               String.Equals(service, "ftdibus", StringComparison.OrdinalIgnoreCase);
    }

    static string NodeService(uint node)
    {
        uint type, size = 512;
        var name = new StringBuilder(256);
        return CM_Get_DevNode_Registry_PropertyW(node, 5, out type, name, ref size, 0) == 0
            ? name.ToString() : "";
    }

    // Never turn a VHCI import into a new physical export, even via a downstream hub.
    internal static bool HostController(string service)
    {
        switch (service.ToLowerInvariant())
        {
            case "usbxhci": case "usbehci": case "usbohci": case "usbuhci": return true;
            default: return false;
        }
    }

    static bool PhysicalBus(uint node)
    {
        for (int depth = 0; depth < 9; ++depth)
        {
            uint parent;
            if (CM_Get_Parent(out parent, node, 0) != 0) return false;
            string service = NodeService(parent);
            if (!service.StartsWith("USBHUB", StringComparison.OrdinalIgnoreCase)) return HostController(service);
            node = parent;
        }
        return false;
    }

    // Redirecting a composite device disconnects every function, not just its serial port.
    static bool AllowedDevice(string service, uint node)
    {
        if (!PhysicalBus(node)) return false;
        if (AllowedFunction(service)) return true;
        uint child;
        if (!String.Equals(service, "usbccgp", StringComparison.OrdinalIgnoreCase) ||
            CM_Get_Child(out child, node, 0) != 0) return false;
        for (;;)
        {
            uint next;
            if (!AllowedFunction(NodeService(child))) return false;
            uint result = CM_Get_Sibling(out next, child, 0);
            if (result == 13) return true; // CR_NO_SUCH_DEVNODE
            if (result != 0) return false;
            child = next;
        }
    }

    static List<Dev> Devices()
    {
        var list = Enumerate(VBOX_USB);
        foreach (var native in Enumerate(NativeUsb))
            if (!list.Exists(x => x.Id == native.Id)) list.Add(native);
        return list;
    }

    // VBoxUSBMon has a port field but cannot reliably distinguish Windows hub numbers.
    static Dev Unique(string busid)
    {
        var all = Devices();
        var matches = all.FindAll(x => x.BusId == busid);
        if (matches.Count != 1) return null;
        Dev d = matches[0];
        if (!d.Stub && (!d.Allowed || all.Exists(x => x != d && x.Port == d.Port &&
            x.Vendor == d.Vendor && x.Product == d.Product))) return null;
        return d;
    }

    internal static byte[] Filter(ushort vid, ushort pid, ushort revision, ushort port)
    {
        if (vid == 0 || port == 0) throw new ArgumentOutOfRangeException();
        byte[] filter = new byte[312];
        BitConverter.GetBytes(0x19670408).CopyTo(filter, 0);
        filter[4] = 4; // CAPTURE, scoped to the monitor file handle
        for (int i = 0; i < 11; i++) filter[8 + i * 4] = 1; // IGNORE
        ushort[] values = { vid, pid, revision, port };
        int[] fields = { 0, 1, 2, 7 };
        for (int i = 0; i < values.Length; i++)
        {
            int offset = 8 + fields[i] * 4;
            filter[offset] = 3; // NUM_EXACT
            BitConverter.GetBytes(values[i]).CopyTo(filter, offset + 2);
        }
        return filter;
    }

    static void Cycle(Dev d, SafeFileHandle monitor)
    {
        Dev now = Unique(d.BusId);
        if (now == null || now.Stub || now.Id != d.Id || !SamePort(d, now))
            throw new InvalidOperationException("USB device changed before capture");
        using (var hub = CreateFile(d.Hub, 0xc0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero))
        {
            if (hub.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
            uint n;
            byte[] filter = Filter(d.Vendor, d.Product, d.Revision, d.Port), result = new byte[12];
            if (!DeviceIoControl(monitor, 0x229844, filter, 312, result, 12, out n, IntPtr.Zero))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "VBoxUSBMon ADD_FILTER");
            if (n != 12 || BitConverter.ToInt32(result, 8) != 0 || BitConverter.ToUInt64(result, 0) == 0)
                throw new InvalidOperationException("VBoxUSBMon rejected capture filter");
            byte[] cycle = new byte[8];
            BitConverter.GetBytes(d.Port).CopyTo(cycle, 0);
            if (!DeviceIoControl(hub, 0x220444, cycle, 8, cycle, 8, out n, IntPtr.Zero))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "USB hub cycle port");
        }
    }

    static bool SamePort(Dev a, Dev b)
    {
        return a.Hub == b.Hub && a.BusId == b.BusId && a.Vendor == b.Vendor &&
               a.Product == b.Product && a.Revision == b.Revision;
    }

    static Dev WaitFor(Dev original, bool stub, int timeout)
    {
        var clock = System.Diagnostics.Stopwatch.StartNew();
        do
        {
            Thread.Sleep(100);
            Dev found = Enumerate(stub ? VBOX_USB : NativeUsb).Find(x => SamePort(original, x) &&
                (stub || (x.Id == original.Id && x.Allowed)));
            if (found != null) return found;
        } while (clock.ElapsedMilliseconds < timeout);
        return null;
    }

    static void Export(Stream stream, string busid, bool bind, Receipt receipt)
    {
        try
        {
            Dev d = Unique(busid);
            if (d == null || !receipt.Matches(d.Id) || (!d.Stub && !bind)) { Fail(stream, 4); return; }
            if (d.Stub) { ServeStub(stream, d); return; }
            using (UsbCaptureDrivers.Acquire())
            {
                bool cycled = false;
                try
                {
                    using (var monitor = CreateFile(@"\\.\VBoxUSBMon", 0xc0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero))
                    {
                        if (monitor.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
                        Cycle(d, monitor);
                        cycled = true;
                        Dev stub = WaitFor(d, true, 5000);
                        if (stub == null) { Fail(stream, 4); return; }
                        ServeStub(stream, stub);
                    }
                }
                finally
                {
                    if (cycled && WaitFor(d, false, 3500) == null)
                        throw new InvalidOperationException("USB native device did not return: " + busid);
                }
            }
        }
        catch (Exception e)
        {
            if (!(e is IOException) && !(e is ObjectDisposedException)) receipt.Error = e.Message;
            throw;
        }
    }
}
