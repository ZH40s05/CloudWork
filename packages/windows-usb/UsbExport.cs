// SPDX-FileCopyrightText: 2020-2023 Frans van Dorsselaer
// SPDX-License-Identifier: GPL-3.0-only
// USB/IP wire and VBoxUSB IOCTL adapter derived from usbipd-win 5.3.0.
// Compile with UsbHelper.cs using .NET Framework 4.8 / C# 5.
// UsbCapture.cs owns temporary native captures for bind requests.
using System;
using System.Collections.Generic;
using System.Collections.Concurrent;
using System.ComponentModel;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;
public static partial class UsbExport
{
    const ushort VERSION = 0x0111, REQ_IMPORT = 0x8003, REP_IMPORT = 0x0003;
    const uint FLAGS_PRESENT = 0x12, SPDRP_DEVICEDESC = 0, SPDRP_LOCATION = 0xD;
    const uint IOCTL_GET_VERSION = 0x22983C, IOCTL_CLAIM = 0x22982C, IOCTL_RELEASE = 0x229830,
               IOCTL_SEND_URB = 0x22981C, IOCTL_SET_CONFIG = 0x229828, IOCTL_SELECT_INTERFACE = 0x229824,
               IOCTL_CLEAR_ENDPOINT = 0x229838;
    const uint MAX_TRANSFER = 16 * 1024 * 1024, MAX_ISO_PACKETS = 65536;
    static readonly Guid USB_HUB = new Guid("F18A0E88-C30C-11D0-8815-00A0C906BED8");
    const uint HUB_CONNECTION_EX = 0x220448, HUB_CONNECTION_EX_V2 = 0x22045C, HUB_DESCRIPTOR = 0x220410;
    static readonly Guid VBOX_USB = new Guid("00873FDF-CAFE-80EE-AA5E-00C04FB1720B");
    [StructLayout(LayoutKind.Sequential)]
    struct DevInfo
    {
        public uint cbSize;
        public Guid ClassGuid;
        public uint DevInst;
        public IntPtr Reserved;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct IfaceInfo
    {
        public uint cbSize;
        public Guid Guid;
        public uint Flags;
        public UIntPtr Reserved;
    }
    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    struct UsbVersion
    {
        public uint Major, Minor;
    }
    [StructLayout(LayoutKind.Sequential, Pack = 1)]
    struct Claim
    {
        public byte InterfaceNumber;
        [MarshalAs(UnmanagedType.U1)]
        public bool Claimed;
    }
    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    struct Iso
    {
        public ushort Length, Offset;
        public uint Status;
    }
    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    struct Urb
    {
        public uint Type, Ep, Direction, Flags, Error;
        public ulong Length;
        public IntPtr Buffer;
        public uint Count;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 8)]
        public Iso[] Packets;
    }
    struct IsoPacket
    {
        public uint Offset, Length, ActualLength, Status;
    }
    internal sealed class Dev
    {
        public string Id, Description, BusId, Path, Hub;
        public bool Stub, Physical;
        public string Driver;
        public string[] FunctionDrivers = new string[0];
        public ushort Bus, Port, Vendor, Product, Revision;
        public uint Speed;
        public byte DeviceClass, SubClass, Protocol, Configuration, Configurations, Interfaces;
    }
    [DllImport("cfgmgr32.dll")]
    static extern uint CM_Get_Parent(out uint parent, uint node, uint flags);
    [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode)]
    static extern uint CM_Get_Device_IDW(uint node, StringBuilder id, uint chars, uint flags);
    [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode)]
    static extern uint CM_Get_Device_Interface_ListW(ref Guid g, string id, StringBuilder paths, uint chars,
                                                     uint flags);
    [DllImport("setupapi.dll", SetLastError = true)]
    static extern IntPtr SetupDiGetClassDevs(ref Guid g, IntPtr e, IntPtr w, uint f);
    [DllImport("setupapi.dll", SetLastError = true)]
    static extern bool SetupDiEnumDeviceInterfaces(IntPtr s, IntPtr d, ref Guid g, uint i, ref IfaceInfo x);
    [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool SetupDiGetDeviceInterfaceDetail(IntPtr s, ref IfaceInfo x, IntPtr p, uint n, out uint r,
                                                       ref DevInfo d);
    [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool SetupDiGetDeviceInstanceId(IntPtr s, ref DevInfo d, StringBuilder b, int n, out int r);
    [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool SetupDiGetDeviceRegistryProperty(IntPtr s, ref DevInfo d, uint p, out uint t, byte[] b, uint n,
                                                        out uint r);
    [DllImport("setupapi.dll")]
    static extern bool SetupDiDestroyDeviceInfoList(IntPtr s);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle CreateFile(string p, uint a, uint sh, IntPtr sa, uint c, uint f, IntPtr t);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool DeviceIoControl(SafeFileHandle h, uint c, byte[] i, uint il, byte[] o, uint ol, out uint n,
                                       IntPtr ov);
    static string Prop(IntPtr s, ref DevInfo d, uint p)
    {
        uint t, n;
        byte[] b = new byte[4096];
        if (!SetupDiGetDeviceRegistryProperty(s, ref d, p, out t, b, (uint)b.Length, out n) || n < 2)
            return "";
        return Encoding.Unicode.GetString(b, 0, (int)n - 2).TrimEnd((char)0);
    }
    static bool ParseBus(string x, out ushort bus, out ushort port)
    {
        bus = port = 0;
        if (x == null)
            return false;
        int a = x.IndexOf("Port_#", StringComparison.OrdinalIgnoreCase),
            z = x.IndexOf("Hub_#", StringComparison.OrdinalIgnoreCase);
        if (a < 0 || z < 0)
            return false;
        int e = x.IndexOf(".", a);
        if (e < 0)
            e = x.Length;
        return UInt16.TryParse(x.Substring(a + 6, e - a - 6), out port) &&
               UInt16.TryParse(x.Substring(z + 5), out bus) && port != 0 && bus != 0;
    }
    // VBoxUSB can expose a synthetic VID/PID. Ask the parent hub for the physical
    // device descriptor and negotiated speed, never infer either from the stub ID.
    static bool ReadDevice(uint node, Dev d)
    {
        uint parent;
        Guid hubClass = USB_HUB;
        StringBuilder id = new StringBuilder(1024), paths = new StringBuilder(32768);
        if (CM_Get_Parent(out parent, node, 0) != 0 || CM_Get_Device_IDW(parent, id, (uint)id.Capacity, 0) != 0 ||
            CM_Get_Device_Interface_ListW(ref hubClass, id.ToString(), paths, (uint)paths.Capacity, 0) != 0 ||
            paths.Length == 0)
            return false;
        d.Hub = paths.ToString();
        using (SafeFileHandle hub = CreateFile(d.Hub, 3, 3, IntPtr.Zero, 3, 0, IntPtr.Zero))
        {
            if (hub.IsInvalid)
                return false;
            // Packed USB_NODE_CONNECTION_INFORMATION_EX: 35 fixed bytes, then pipes.
            byte[] info = new byte[35 + 32 * 12];
            uint n;
            info[0] = (byte)d.Port;
            info[1] = (byte)(d.Port >> 8);
            if (!DeviceIoControl(hub, HUB_CONNECTION_EX, info, 35, info, (uint)info.Length, out n, IntPtr.Zero) ||
                n < 35 || BitConverter.ToUInt32(info, 31) != 1 || info[4] != 18 || info[5] != 1 || info[24] != 0)
                return false;
            d.Vendor = BitConverter.ToUInt16(info, 12);
            d.Product = BitConverter.ToUInt16(info, 14);
            d.Revision = BitConverter.ToUInt16(info, 16);
            d.DeviceClass = info[8];
            d.SubClass = info[9];
            d.Protocol = info[10];
            d.Configurations = info[21];
            d.Configuration = info[22];
            d.Speed = info[23] == 3 ? 5u : (uint)info[23] + 1;
            // EX may report high speed for USB 3; V2 distinguishes operating speed from capability.
            byte[] v2 = new byte[16];
            v2[0] = info[0];
            v2[1] = info[1];
            v2[4] = 16;
            v2[8] = 7;
            if (DeviceIoControl(hub, HUB_CONNECTION_EX_V2, v2, 16, v2, 16, out n, IntPtr.Zero) && n >= 16 &&
                (v2[8] & 4) != 0 && (v2[12] & 5) != 0)
                d.Speed = 5;
            // USB_DESCRIPTOR_REQUEST followed by USB_CONFIGURATION_DESCRIPTOR.
            // An unconfigured device may have no current configuration to query.
            byte[] cfg = new byte[21];
            cfg[0] = info[0];
            cfg[1] = info[1];
            cfg[7] = 2;
            cfg[10] = 9;
            if (DeviceIoControl(hub, HUB_DESCRIPTOR, cfg, 21, cfg, 21, out n, IntPtr.Zero) && n >= 21 && cfg[12] == 9 &&
                cfg[13] == 2)
                d.Interfaces = cfg[16];
            return info[23] <= 3;
        }
    }
    static List<Dev> Enumerate(Guid g)
    {
        List<Dev> r = new List<Dev>();

        IntPtr s = SetupDiGetClassDevs(ref g, IntPtr.Zero, IntPtr.Zero, FLAGS_PRESENT);
        if (s == new IntPtr(-1))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        try
        {
            for (uint i = 0;; i++)
            {
                IfaceInfo x = new IfaceInfo();
                x.cbSize = (uint)Marshal.SizeOf(typeof(IfaceInfo));
                x.Guid = g;
                DevInfo d = new DevInfo();
                d.cbSize = (uint)Marshal.SizeOf(typeof(DevInfo));
                uint need;
                if (!SetupDiEnumDeviceInterfaces(s, IntPtr.Zero, ref g, i, ref x))
                {
                    int e = Marshal.GetLastWin32Error();
                    if (e == 259)
                        break;
                    throw new Win32Exception(e);
                }
                SetupDiGetDeviceInterfaceDetail(s, ref x, IntPtr.Zero, 0, out need, ref d);
                if (need < 6 || need > 65536)
                    continue;
                IntPtr p = Marshal.AllocHGlobal((int)need);
                try
                {
                    Marshal.WriteInt32(p, IntPtr.Size == 8 ? 8 : 6);
                    if (!SetupDiGetDeviceInterfaceDetail(s, ref x, p, need, out need, ref d))
                        continue;
                    StringBuilder id = new StringBuilder(1024);
                    int req;
                    if (!SetupDiGetDeviceInstanceId(s, ref d, id, id.Capacity, out req))
                        continue;
                    ushort bus, port;
                    if (!ParseBus(Prop(s, ref d, SPDRP_LOCATION), out bus, out port))
                        continue;
                    Dev device = new Dev { Id = id.ToString(), Path = Marshal.PtrToStringUni(IntPtr.Add(p, 4)),
                                           Bus = bus, Port = port,
                                           BusId = bus.ToString(CultureInfo.InvariantCulture) + "-" +
                                                   port.ToString(CultureInfo.InvariantCulture) };
                    if (r.Exists(delegate(Dev z) {
                            return String.Equals(z.Id, device.Id, StringComparison.OrdinalIgnoreCase);
                        }))
                        continue;
                    device.Stub = g == VBOX_USB;
                    device.Physical = !device.Stub && PhysicalBus(d.DevInst);
                    device.Driver = NodeService(d.DevInst);
                    if (device.Physical) device.FunctionDrivers = ChildDrivers(d.DevInst);
                    if (!ReadDevice(d.DevInst, device))
                        continue;
                    device.Description = String.Format(CultureInfo.InvariantCulture, "{0:X4}:{1:X4} {2}", device.Vendor,
                                                       device.Product, Prop(s, ref d, SPDRP_DEVICEDESC));
                    r.Add(device);
                }
                finally
                {
                    Marshal.FreeHGlobal(p);
                }
            }
        }
        finally
        {
            SetupDiDestroyDeviceInfoList(s);
        }
        return r;
    }
    public static string State() { return State(Devices()); }
    internal static string State(List<Dev> inventory)
    {
        var devices = inventory.FindAll(d => d.Stub || d.Physical).ConvertAll(d => new {
            d.BusId, DeviceName = d.Description, d.Description,
            InstanceId = d.Id, VendorId = d.Vendor, ProductId = d.Product,
            d.Driver, d.FunctionDrivers, d.Physical, d.Stub, d.DeviceClass, d.Interfaces,
            // 0.5.14 requires this legacy pipe field for cleanup. Report service
            // presence only; no driver or product is rated for USB/IP support.
            Compatibility = d.Stub ? "shared" : String.IsNullOrEmpty(d.Driver) && d.FunctionDrivers.Length == 0
                ? "unverified" : "known-driver",
            ClientIPAddress = Receipt.Busy(d.BusId) ? "127.0.0.1" : null
        });
        return new System.Web.Script.Serialization.JavaScriptSerializer().Serialize(new { Devices = devices });
    }
    static ushort Be16(byte[] b, int i)
    {
        return (ushort)((b[i] << 8) | b[i + 1]);
    }
    static uint Be32(byte[] b, int i)
    {
        return ((uint)b[i] << 24) | ((uint)b[i + 1] << 16) | ((uint)b[i + 2] << 8) | b[i + 3];
    }
    static void W32(byte[] b, int i, uint n)
    {
        b[i] = (byte)(n >> 24);
        b[i + 1] = (byte)(n >> 16);
        b[i + 2] = (byte)(n >> 8);
        b[i + 3] = (byte)n;
    }
    static byte[] Read(Stream s, int n)
    {
        if (n < 0 || n > MAX_TRANSFER)
            throw new InvalidDataException("USB/IP length out of range");
        byte[] b = new byte[n];
        int o = 0;
        while (o < n)
        {
            int k = s.Read(b, o, n - o);
            if (k <= 0)
                throw new EndOfStreamException();
            o += k;
        }
        return b;
    }
    static byte[] MarshalBytes(object x)
    {
        int n = Marshal.SizeOf(x);
        IntPtr p = Marshal.AllocHGlobal(n);
        try
        {
            Marshal.StructureToPtr(x, p, false);
            byte[] b = new byte[n];
            Marshal.Copy(p, b, 0, n);
            return b;
        }
        finally
        {
            Marshal.FreeHGlobal(p);
        }
    }
    static T FromBytes<T>(byte[] b)
    {
        IntPtr p = Marshal.AllocHGlobal(b.Length);
        try
        {
            Marshal.Copy(b, 0, p, b.Length);
            return (T)Marshal.PtrToStructure(p, typeof(T));
        }
        finally
        {
            Marshal.FreeHGlobal(p);
        }
    }
    // VBoxUSB may keep an interrupt IN pending indefinitely. Use a separate OVERLAPPED
    // for each call and keep both managed buffers and the native event alive until completion.
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetOverlappedResult(SafeFileHandle h, IntPtr op, out uint count, bool wait);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CancelIoEx(SafeFileHandle h, IntPtr op);
    static void Ioctl(SafeFileHandle h, uint code, byte[] input, byte[] output,
                      CancellationToken token = default(CancellationToken))
    {
        using (var done = new ManualResetEvent(false))
        {
            var op = new NativeOverlapped { EventHandle = done.SafeWaitHandle.DangerousGetHandle() };
            var native = Marshal.AllocHGlobal(Marshal.SizeOf(op));
            GCHandle a = default(GCHandle), b = default(GCHandle);
            try
            {
                Marshal.StructureToPtr(op, native, false);
                if (input != null)
                    a = GCHandle.Alloc(input, GCHandleType.Pinned);
                if (output != null)
                    b = GCHandle.Alloc(output, GCHandleType.Pinned);
                token.ThrowIfCancellationRequested();
                uint size;
                if (DeviceIoControl(h, code, input, input == null ? 0 : (uint)input.Length, output,
                                    output == null ? 0 : (uint)output.Length, out size, native))
                    return;
                int err = Marshal.GetLastWin32Error();
                if (err != 997)
                    throw new Win32Exception(err);
                using (token.Register(delegate { CancelIoEx(h, native); }))
                {
                    if (!GetOverlappedResult(h, native, out size, true))
                        throw new Win32Exception(Marshal.GetLastWin32Error());
                }
            }
            finally
            {
                if (a.IsAllocated)
                    a.Free();
                if (b.IsAllocated)
                    b.Free();
                Marshal.FreeHGlobal(native);
            }
        }
    }
    static void Fail(Stream s, uint status, Receipt receipt, string reason)
    {
        receipt.ExportError = reason;
        byte[] b = new byte[8];
        b[0] = 1;
        b[1] = 17;
        b[2] = 0;
        b[3] = 3;
        W32(b, 4, status);
        s.Write(b, 0, b.Length);
        s.Flush();
    }
    internal static void Run(Stream stream, string busid, bool bind, Receipt receipt)
    {
        if (stream == null)
            throw new ArgumentNullException("stream");
        if (!stream.CanRead || !stream.CanWrite)
            throw new ArgumentException("Readable and writable stream required");
        byte[] op = Read(stream, 8);
        byte[] n = Read(stream, 32);
        if (Be16(op, 0) != VERSION || Be16(op, 2) != REQ_IMPORT || Be32(op, 4) != 0)
            throw new InvalidDataException("Expected USB/IP OP_REQ_IMPORT");
        int end = Array.IndexOf(n, (byte)0);
        if (end <= 0 || end >= n.Length)
            throw new InvalidDataException("Missing busid terminator");
        string asked = Encoding.ASCII.GetString(n, 0, end);
        if (!String.Equals(asked, busid, StringComparison.Ordinal))
            throw new InvalidDataException("Import busid mismatch");
        Export(stream, busid, bind, receipt);
    }
    static void ServeStub(Stream stream, Dev d, Receipt receipt, SerialEndpoint serial)
    {
        using (SafeFileHandle h = CreateFile(d.Path, 3, 3, IntPtr.Zero, 3, 0x40000000, IntPtr.Zero))
        {
            if (h.IsInvalid)
            {
                Fail(stream, 1, receipt, "VBoxUSB open: " + new Win32Exception(Marshal.GetLastWin32Error()).Message);
                return;
            }
            byte[] ver = new byte[8];
            Ioctl(h, IOCTL_GET_VERSION, null, ver);
            // VBoxUSB ABI minimum is 5.0; minor versions are backwards compatible.
            if (FromBytes<UsbVersion>(ver).Major != 5)
            {
                Fail(stream, 1, receipt, "Unexpected VBoxUSB ABI version");
                return;
            }
            byte[] ci = MarshalBytes(new Claim()), co = new byte[Marshal.SizeOf(typeof(Claim))];
            Ioctl(h, IOCTL_CLAIM, ci, co);
            if (!FromBytes<Claim>(co).Claimed)
            {
                Fail(stream, 2, receipt, "VBoxUSB device claim failed: " + d.BusId);
                return;
            }
            try
            {
                SendImportSuccess(stream, d);
                Serve(stream, h, serial);
            }
            finally
            {
                try
                {
                    Ioctl(h, IOCTL_RELEASE, ci, co);
                }
                catch (Win32Exception)
                {
                }
            }
        }
    }
    static void W16(byte[] b, int i, ushort n)
    {
        b[i] = (byte)(n >> 8);
        b[i + 1] = (byte)n;
    }
    static void SendImportSuccess(Stream s, Dev d)
    {
        byte[] b = new byte[320];
        W16(b, 0, VERSION);
        W16(b, 2, REP_IMPORT);
        // Identify the physical hub port, not the transient VBox stub or its serial number.
        byte[] id = Encoding.ASCII.GetBytes("/usb/" + d.BusId), bus = Encoding.ASCII.GetBytes(d.BusId);
        Array.Copy(id, 0, b, 8, Math.Min(255, id.Length));
        Array.Copy(bus, 0, b, 264, Math.Min(31, bus.Length));
        W32(b, 296, d.Bus);
        W32(b, 300, d.Port);
        W32(b, 304, d.Speed);
        W16(b, 308, d.Vendor);
        W16(b, 310, d.Product);
        W16(b, 312, d.Revision);
        b[314] = d.DeviceClass;
        b[315] = d.SubClass;
        b[316] = d.Protocol;
        b[317] = d.Configuration;
        b[318] = d.Configurations;
        b[319] = d.Interfaces;
        s.Write(b, 0, b.Length);
        s.Flush();
    }
    static IsoPacket[] ReadIsoPackets(Stream s, uint count, uint transferLength)
    {
        if (count == 0 || count > MAX_ISO_PACKETS)
            throw new InvalidDataException("ISO packet count out of range");
        int n = checked((int)count * 16);
        byte[] raw = Read(s, n);
        IsoPacket[] packets = new IsoPacket[(int)count];
        ulong total = 0;
        for (int i = 0; i < packets.Length; i++)
        {
            int o = i * 16;
            uint offset = Be32(raw, o), length = Be32(raw, o + 4);
            if (length > UInt16.MaxValue)
                throw new InvalidDataException("ISO packet too large");
            if (offset != total)
                throw new InvalidDataException("Non-contiguous ISO packet");
            total += (ulong)length;
            if (total > transferLength)
                throw new InvalidDataException("ISO packet lengths exceed transfer length");
            packets[i].Offset = offset;
            packets[i].Length = length;
        }
        if (total != transferLength)
            throw new InvalidDataException("ISO packet lengths do not match transfer length");
        return packets;
    }
    static void WriteIsoPackets(Stream s, IsoPacket[] packets)
    {
        byte[] raw = new byte[checked(packets.Length * 16)];
        for (int i = 0; i < packets.Length; i++)
        {
            int o = i * 16;
            W32(raw, o, packets[i].Offset);
            W32(raw, o + 4, packets[i].Length);
            W32(raw, o + 8, packets[i].ActualLength);
            W32(raw, o + 12, packets[i].Status);
        }
        if (raw.Length > 0)
            s.Write(raw, 0, raw.Length);
    }
    static uint ErrorCode(uint error)
    {
        switch (error)
        {
        case 0:
            return 0;
        case 1:
            return unchecked((uint)-32);
        case 2:
            return unchecked((uint)-62);
        case 3:
            return unchecked((uint)-84);
        case 4:
            return unchecked((uint)-71);
        case 5:
            return unchecked((uint)-121);
        case 6:
            return unchecked((uint)-75);
        default:
            return unchecked((uint)-71);
        }
    }
    // All USB/IP transfer responses include the full 28-byte union after the 20-byte basic header.
    internal static byte[] SubmitReply(uint seq, uint status, uint actual, uint packetCount)
    {
        byte[] r = new byte[48];
        W32(r, 0, 3);
        W32(r, 4, seq);
        W32(r, 20, status);
        W32(r, 24, actual);
        W32(r, 32, packetCount);
        return r;
    }
    static void ReplyNoData(Stream s, uint seq, uint status, uint packetCount)
    {
        byte[] r = SubmitReply(seq, status, 0, packetCount);
        s.Write(r, 0, r.Length);
        s.Flush();
    }
    static void Transfer(SafeFileHandle h, byte[] buf, ref Urb u, CancellationToken token)
    {
        GCHandle pin = default(GCHandle);
        try
        {
            if (buf.Length > 0)
            {
                pin = GCHandle.Alloc(buf, GCHandleType.Pinned);
                u.Buffer = pin.AddrOfPinnedObject();
            }
            byte[] raw = MarshalBytes(u);
            Ioctl(h, IOCTL_SEND_URB, raw, raw, token);
            u = FromBytes<Urb>(raw);
        }
        finally
        {
            if (pin.IsAllocated)
                pin.Free();
        }
    }
    static void ServeNonIso(Stream s, SafeFileHandle h, byte[] b, uint seq, uint dir, uint ep, uint len,
                            uint packetCount, byte[] data, CancellationToken token)
    {
        bool control = ep == 0;
        if (control)
        {
            byte bm = b[40], rq = b[41];
            if (bm == 0 && rq == 9)
            {
                Ioctl(h, IOCTL_SET_CONFIG, new byte[] { b[42] }, null);
                ReplyNoData(s, seq, 0, packetCount);
                return;
            }
            if (bm == 1 && rq == 11)
            {
                Ioctl(h, IOCTL_SELECT_INTERFACE, new byte[] { b[44], b[42] }, null);
                ReplyNoData(s, seq, 0, packetCount);
                return;
            }
            if (bm == 2 && rq == 1 && b[42] == 0 && b[43] == 0)
            {
                Ioctl(h, IOCTL_CLEAR_ENDPOINT, new byte[] { b[44] }, null);
                ReplyNoData(s, seq, 0, packetCount);
                return;
            }
        }
        byte[] buf = control ? new byte[len + 8] : data;
        if (control)
        {
            Buffer.BlockCopy(b, 40, buf, 0, 8);
            if (dir == 0 && data.Length > 0)
                Buffer.BlockCopy(data, 0, buf, 8, data.Length);
        }
        Urb u = new Urb { Type = control ? 4u : (Be32(b, 36) == 0 ? 2u : 3u),
                          Ep = ep,
                          Direction = dir == 1 ? 1u : 2u,
                          Flags = dir == 1 && (Be32(b, 20) & 1) == 0 ? 1u : 0u,
                          Length = (ulong)buf.Length,
                          Packets = new Iso[8] };
        Transfer(h, buf, ref u, token);
        int actual = (int)Math.Min((ulong)buf.Length, u.Length);
        if (control)
            actual = actual > 8 ? actual - 8 : 0;
        byte[] r = SubmitReply(seq, ErrorCode(u.Error), (uint)actual, packetCount);
        s.Write(r, 0, r.Length);
        if (dir == 1 && actual > 0)
            s.Write(buf, control ? 8 : 0, actual);
        s.Flush();
    }
    static void ServeIso(Stream s, SafeFileHandle h, byte[] b, uint seq, uint dir, uint ep, byte[] data,
                         IsoPacket[] packets, CancellationToken token)
    {
        int bufferOffset = 0, actualTotal = 0;
        uint errors = 0;
        GCHandle pin = GCHandle.Alloc(data, GCHandleType.Pinned);
        try
        {
            int next = 0;
            while (next < packets.Length)
            {
                int first = next;
                Urb u = new Urb { Type = 1, Ep = ep, Direction = dir == 1 ? 1u : 2u, Packets = new Iso[8],
                                  Buffer = IntPtr.Add(pin.AddrOfPinnedObject(), bufferOffset) };
                // Packet offsets are relative to this URB and must fit in a ushort.
                while (next < packets.Length && u.Count < 8 && u.Length <= UInt16.MaxValue)
                {
                    uint length = packets[next++].Length;
                    u.Packets[u.Count++] = new Iso { Length = (ushort)length, Offset = (ushort)u.Length };
                    u.Length += length;
                }
                bufferOffset = checked(bufferOffset + (int)u.Length);
                byte[] raw = MarshalBytes(u);
                Ioctl(h, IOCTL_SEND_URB, raw, raw, token);
                u = FromBytes<Urb>(raw);
                if (u.Packets == null || u.Count != (uint)(next - first))
                    throw new InvalidDataException("Invalid ISO packet count");
                for (int i = first; i < next; i++)
                {
                    Iso result = u.Packets[i - first];
                    if (result.Length > packets[i].Length)
                        throw new InvalidDataException("Oversized ISO packet");
                    packets[i].ActualLength = result.Length;
                    packets[i].Status = ErrorCode(result.Status);
                    if (packets[i].Status != 0)
                        errors++;
                    actualTotal += result.Length;
                }
            }
        }
        finally
        {
            pin.Free();
        }
        // USB/IP packs short IN packets without gaps and reports errors per packet.
        byte[] r = SubmitReply(seq, 0, (uint)actualTotal, (uint)packets.Length);
        W32(r, 28, Be32(b, 28));
        W32(r, 36, errors);
        s.Write(r, 0, r.Length);
        if (dir == 1 && actualTotal > 0)
        {
            int dst = 0;
            foreach (IsoPacket p in packets)
            {
                if (dst != p.Offset)
                    Buffer.BlockCopy(data, (int)p.Offset, data, dst, (int)p.ActualLength);
                dst += (int)p.ActualLength;
            }
            s.Write(data, 0, actualTotal);
        }
        WriteIsoPackets(s, packets);
        s.Flush();
    }

    // Use only a locally read, unambiguous CDC-ACM union. A composite device may also
    // have bulk IN endpoints for JTAG, storage or a vendor protocol: never read those ahead.
    internal sealed class SerialEndpoint
    {
        internal int Number, PacketSize, Configuration;
        internal static SerialEndpoint Parse(byte[] cfg)
        {
            if (cfg.Length < 9 || cfg[0] != 9 || cfg[1] != 2 || cfg[5] == 0 ||
                BitConverter.ToUInt16(cfg, 2) != cfg.Length) return null;
            int control = -1, data = -1, number = -1, cls = -1, sub = -1, inputs = 0;
            SerialEndpoint result = null;
            for (int i = 9; i < cfg.Length; i += cfg[i])
            {
                int size = cfg[i];
                if (size < 2 || i + size > cfg.Length) return null;
                switch (cfg[i + 1])
                {
                case 4: // INTERFACE
                    if (size < 9 || cfg[i + 3] != 0) return null; // no alternate settings
                    number = cfg[i + 2]; cls = cfg[i + 5]; sub = cfg[i + 6];
                    break;
                case 0x24: // CS_INTERFACE, Union Functional Descriptor
                    if (cls != 2 || sub != 2 || size < 3 || cfg[i + 2] != 6) break;
                    if (size != 5 || control >= 0 || cfg[i + 3] != number) return null;
                    control = number; data = cfg[i + 4];
                    break;
                case 5: // ENDPOINT
                    if (size < 7) return null;
                    int address = cfg[i + 2];
                    if ((address & 128) == 0) break;
                    int bit = 1 << (address & 15);
                    if ((address & 0x70) != 0 || bit == 1 || (inputs & bit) != 0) return null;
                    inputs |= bit;
                    if (data < 0 || number != data || cls != 10 || (sub != 0 && sub != 2) || cfg[i + 3] != 2) break;
                    int mps = BitConverter.ToUInt16(cfg, i + 4);
                    if (result != null || (mps != 8 && mps != 16 && mps != 32 && mps != 64 && mps != 512)) return null;
                    result = new SerialEndpoint { Number = address & 15, PacketSize = mps,
                                                  Configuration = cfg[5] };
                    break;
                }
            }
            return result;
        }
        internal static SerialEndpoint Probe(Dev d)
        {
            if (d.Configurations != 1) return null;
            using (var hub = CreateFile(d.Hub, 3, 3, IntPtr.Zero, 3, 0, IntPtr.Zero))
            {
                if (hub.IsInvalid) return null;
                // USB_DESCRIPTOR_REQUEST followed by the entire configuration.
                byte[] request = new byte[12 + 4096];
                BitConverter.GetBytes(d.Port).CopyTo(request, 0);
                request[7] = 2; request[11] = 16;
                uint n;
                if (!DeviceIoControl(hub, HUB_DESCRIPTOR, request, (uint)request.Length, request,
                                     (uint)request.Length, out n, IntPtr.Zero) || n < 21 || n > request.Length) return null;
                int total = BitConverter.ToUInt16(request, 14);
                if (total < 9 || total > n - 12) return null;
                var cfg = new byte[total];
                Buffer.BlockCopy(request, 12, cfg, 0, cfg.Length);
                return Parse(cfg);
            }
        }
    }

    // Keep a local URB posted between remote submissions. One packet per read preserves
    // short packets (including ZLPs), and the bounded FIFO applies backpressure locally.
    internal sealed class SerialInput : IDisposable
    {
        internal sealed class Packet { internal byte[] Data; internal uint Status; }
        readonly BlockingCollection<Packet> fifo = new BlockingCollection<Packet>(16);
        readonly CancellationTokenSource stop = new CancellationTokenSource();
        readonly Thread pump;
        readonly int mps;
        Exception failure;
        readonly object consumer = new object();
        volatile bool closed;
        internal SerialInput(int packetSize, Func<CancellationToken, Packet> read)
        {
            mps = packetSize;
            pump = new Thread(delegate() {
                try
                {
                    for (;;)
                    {
                        stop.Token.ThrowIfCancellationRequested();
                        Packet p = read(stop.Token);
                        if (p.Data.Length > mps) throw new InvalidDataException("Invalid USB packet size");
                        fifo.Add(p, stop.Token);
                        if (p.Status != 0) break;
                    }
                }
                catch (Exception error) { if (!stop.IsCancellationRequested) failure = error; }
                finally { fifo.CompleteAdding(); }
            }) { IsBackground = true, Name = "CloudWork CDC IN" };
            pump.Start();
        }
        internal uint Read(byte[] buffer, bool shortNotOk, CancellationToken token, out int actual)
        {
            lock (consumer)
            {
                if (closed) { actual = 0; return unchecked((uint)-104); }
                return Consume(buffer, shortNotOk, token, out actual);
            }
        }
        uint Consume(byte[] buffer, bool shortNotOk, CancellationToken token, out int actual)
        {
            actual = 0;
            while (actual < buffer.Length)
            {
                Packet packet;
                if (!fifo.TryTake(out packet, Timeout.Infinite, token))
                {
                    if (failure != null) throw new IOException("USB serial endpoint failed", failure);
                    return unchecked((uint)-104);
                }
                if (closed) return unchecked((uint)-104);
                int count = Math.Min(buffer.Length - actual, packet.Data.Length);
                Buffer.BlockCopy(packet.Data, 0, buffer, actual, count);
                actual += count;
                if (packet.Status != 0) return packet.Status;
                if (count < packet.Data.Length) return unchecked((uint)-75);
                if (count < mps) break;
            }
            return shortNotOk && actual < buffer.Length ? unchecked((uint)-121) : 0;
        }
        void Stop()
        {
            closed = true;
            stop.Cancel();
            pump.Join(); // GetOverlappedResult must finish before releasing the device.
        }
        public void Dispose()
        {
            Stop();
            lock (consumer) fifo.Dispose();
            stop.Dispose();
        }
    }

    // A lane serializes one endpoint and direction. Independent lanes must progress
    // even while a CDC notification or a bulk read is pending. Only the reader
    // mutates lane tails; the gate orders completion vs UNLINK on the wire.
    internal sealed class Transfers : IDisposable
    {
        readonly object gate = new object();
        readonly Stream stream;
        readonly SafeFileHandle device;
        readonly Dictionary<uint, CancellationTokenSource> pending = new Dictionary<uint, CancellationTokenSource>();
        readonly Dictionary<uint, Task> lanes = new Dictionary<uint, Task>();
        long reserved;
        bool closing;
        readonly SerialEndpoint serial;
        readonly object serialGate = new object();
        SerialInput input;
        bool configured;
        int generation;
        internal Transfers(Stream s, SafeFileHandle h, SerialEndpoint endpoint = null)
        {
            stream = s;
            device = h;
            serial = endpoint;
        }
        void ResetSerial(SerialInput expected = null)
        {
            lock (serialGate)
            {
                if (input == null || (expected != null && input != expected)) return;
                input.Dispose();
                input = null;
            }
        }
        SerialInput.Packet ReadPacket(CancellationToken token)
        {
            byte[] buf = new byte[serial.PacketSize];
            var u = new Urb { Type = 2, Ep = (uint)serial.Number, Direction = 1, Flags = 1,
                              Length = (ulong)buf.Length, Packets = new Iso[8] };
            Transfer(device, buf, ref u, token);
            if (u.Length > (ulong)buf.Length) throw new InvalidDataException("CDC IN length");
            Array.Resize(ref buf, (int)u.Length);
            return new SerialInput.Packet { Data = buf, Status = ErrorCode(u.Error) };
        }
        void ReadSerial(Stream response, byte[] header, uint seq, uint count, byte[] data, CancellationToken token, int submitted)
        {
            SerialInput reader;
            lock (serialGate)
            {
                token.ThrowIfCancellationRequested();
                if (submitted != generation)
                {
                    byte[] retired = SubmitReply(seq, unchecked((uint)-104), 0, count);
                    response.Write(retired, 0, retired.Length);
                    return;
                }
                if (input == null) input = new SerialInput(serial.PacketSize, ReadPacket);
                reader = input;
            }
            int actual;
            uint status;
            try { status = reader.Read(data, (Be32(header, 20) & 1) != 0, token, out actual); }
            catch { ResetSerial(reader); throw; }
            if (status != 0 && status != unchecked((uint)-121)) ResetSerial(reader);
            byte[] reply = SubmitReply(seq, status, (uint)actual, count);
            response.Write(reply, 0, reply.Length);
            response.Write(data, 0, actual);
        }
        internal void Submit(byte[] header)
        {
            uint seq = Be32(header, 4), dir = Be32(header, 12), ep = Be32(header, 16), len = Be32(header, 24),
                 count = Be32(header, 32);
            if (ep > 15 || dir > 1 || len > MAX_TRANSFER)
                throw new InvalidDataException("Invalid USB/IP transfer");
            bool iso = count != 0 && count != UInt32.MaxValue;
            if (iso && (ep == 0 || count > MAX_ISO_PACKETS))
                throw new InvalidDataException("Invalid ISO endpoint/count");
            long cost = len + (iso ? count * 32L : 0);
            var cancel = new CancellationTokenSource();
            lock (gate)
            {
                if (closing || pending.Count >= 128 || reserved + cost > 64 * 1024 * 1024 || pending.ContainsKey(seq))
                    throw new InvalidDataException("Invalid or excessive outstanding URBs");
                reserved += cost;
                pending.Add(seq, cancel);
            }
            byte[] data = dir == 0 ? Read(stream, (int)len) : new byte[len];
            IsoPacket[] packets = iso ? ReadIsoPackets(stream, count, len) : null;
            uint lane = ep == 0 ? 0 : ep | (dir << 7);
            int submitted = generation;
            bool readSerial = serial != null && dir == 1 && ep == serial.Number && len > 0 && configured;
            bool configure = serial != null && ep == 0 && header[40] == 0 && header[41] == 9;
            bool reset = configure || (serial != null && ep == 0 &&
                ((header[40] == 1 && header[41] == 11) ||
                 (header[40] == 2 && header[41] == 1 && header[44] == (128 | serial.Number))));
            Task previous;
            if (!lanes.TryGetValue(lane, out previous))
                previous = Task.FromResult(0);
            lanes[lane] = previous.ContinueWith(delegate(Task ignored) {
                try
                {
                    cancel.Token.ThrowIfCancellationRequested();
                    using (var response = new MemoryStream())
                    {
                        if (iso)
                            ServeIso(response, device, header, seq, dir, ep, data, packets, cancel.Token);
                        else if (readSerial)
                            ReadSerial(response, header, seq, count, data, cancel.Token, submitted);
                        else
                        {
                            if (reset)
                            {
                                lock (serialGate) { generation++; ResetSerial(); }
                            }
                            ServeNonIso(response, device, header, seq, dir, ep, len, count, data, cancel.Token);
                            if (configure) configured = header[42] == serial.Configuration;
                        }
                        lock (gate)
                        {
                            if (!closing && !cancel.IsCancellationRequested)
                            {
                                response.WriteTo(stream);
                                stream.Flush();
                                pending.Remove(seq);
                            }
                        }
                    }
                }
                catch (Exception)
                {
                    if (!cancel.IsCancellationRequested)
                        stream.Dispose();
                }
                finally
                {
                    lock (gate)
                    {
                        reserved -= cost;
                        // A peer may already have reused the completed sequence number.
                        CancellationTokenSource owner;
                        if (pending.TryGetValue(seq, out owner) && owner == cancel)
                            pending.Remove(seq);
                        cancel.Dispose();
                    }
                }
            }, TaskScheduler.Default);
            // Do not submit to a new endpoint before its configuration has taken effect.
            if (reset || ep == 0 && ((header[40] == 0 && header[41] == 9) || (header[40] == 1 && header[41] == 11)))
                lanes[lane].Wait();
        }
        internal void Unlink(byte[] header)
        {
            lock (gate)
            {
                CancellationTokenSource cancel;
                uint status = 0;
                if (pending.TryGetValue(Be32(header, 20), out cancel) && !cancel.IsCancellationRequested)
                {
                    cancel.Cancel();
                    status = unchecked((uint)-104);
                }
                byte[] r = new byte[48];
                W32(r, 0, 4);
                W32(r, 4, Be32(header, 4));
                W32(r, 20, status);
                stream.Write(r, 0, r.Length);
                stream.Flush();
            }
        }
        public void Dispose()
        {
            lock (gate)
            {
                closing = true;
                foreach (var cancel in pending.Values)
                    cancel.Cancel();
            }
            Task.WaitAll(new List<Task>(lanes.Values).ToArray());
            ResetSerial();
            foreach (var cancel in pending.Values)
                cancel.Dispose();
        }
    }
    static void Serve(Stream s, SafeFileHandle h, SerialEndpoint serial)
    {
        using (var transfers = new Transfers(s, h, serial))
        {
            while (true)
            {
                byte[] header = Read(s, 48);
                switch (Be32(header, 0))
                {
                case 1:
                    transfers.Submit(header);
                    break;
                case 2:
                    transfers.Unlink(header);
                    break;
                default:
                    throw new InvalidDataException("Unsupported USB/IP command");
                }
            }
        }
    }
}
