// Compile with the helper sources, pinned hashes and /main:UsbExportTests. No hardware required.
using System;
using System.IO;
using System.Collections.Generic;
using System.Threading;
using System.Web.Script.Serialization;

static class UsbExportTests
{
    static void Check(bool ok, string message)
    {
        if (!ok) throw new Exception(message);
    }

    static void Inventory()
    {
        var devices = new List<UsbExport.Dev>();
        string[] services = { "USBSer", "HidUsb", "USBSTOR", "futureDriver", "", "usbccgp", "usbccgp", "usbccgp", "usbccgp", "RNDISMP" };
        for (int i = 0; i < services.Length; ++i)
        {
            var d = new UsbExport.Dev { Physical = true, BusId = "3-" + (i + 1), Id = "instance-" + i,
                Hub = "physical", Port = (ushort)(i + 1), Vendor = 123, Product = 478, Description = "Test", Driver = services[i] };
            if (i == 5) d.FunctionDrivers = new [] { "winusb", "silabser" };
            if (i == 6) d.FunctionDrivers = new [] { "winusb", "HidUsb" };
            if (i == 7) d.FunctionDrivers = new [] { "winusb", "" };
            devices.Add(d);
        }
        devices.Add(new UsbExport.Dev { Stub = true, BusId = "4-3", Description = "Stub", Id = "stub" });
        devices.Add(new UsbExport.Dev { BusId = "7-8", Id = "virtual", Driver = "winusb" });
        var json = new JavaScriptSerializer().Deserialize<Dictionary<string, Dictionary<string, object>[]>>(UsbExport.State(devices));
        var rows = json["Devices"];
        Check(rows.Length == services.Length + 1, "enumerate all physical devices and existing stubs");
        for (int i = 0; i < rows.Length; ++i)
        {
            var row = rows[i];
            Check((string)row["Description"] == devices[i].Description, "keep native descriptions unmodified");
            Check((bool)row["Physical"] == devices[i].Physical, "native source marker");
            Check((string)row["Driver"] == devices[i].Driver, "native service: " + i);
            Check((string)row["Compatibility"] == (devices[i].Stub ? "shared" : i == 4 ? "unverified" : "known-driver"),
                  "old clients receive presence, not a driver whitelist");
            Check(UsbExport.Unique(devices, (string)row["BusId"]) == devices[i], "eligible regardless of driver: " + i);
        }
        Check(UsbExport.FunctionNode(@"USB\VID_1234&PID_ABCD&MI_0a\one"), "USB interface PDO");
        Check(!UsbExport.FunctionNode(@"USB\VID_1234&PID_ABCD\downstream") &&
              !UsbExport.FunctionNode(@"HID\VID_1234&PID_ABCD&MI_01\collection") &&
              !UsbExport.FunctionNode(@"USB\VID_1234&PID_ABCD\serial&MI_01") &&
              !UsbExport.FunctionNode(@"USB\VID_1234&PID_ABCD&MI_ZZ\bad"), "unrelated child is not an interface");
        var functions = new System.Collections.ArrayList((System.Collections.ICollection)rows[6]["FunctionDrivers"]);
        Check(functions.Count == 2 && (string)functions[1] == "HidUsb", "preserve all real function services");
        try { UsbExport.Unique(devices, "7-8"); throw new Exception("recursive virtual export"); }
        catch (InvalidOperationException e) { Check(e.Message.Contains("physical"), "physical provenance"); }
        devices.Add(new UsbExport.Dev { Physical = true, BusId = "9-2", Port = 2, Vendor = 123, Product = 478 });
        try { UsbExport.Unique(devices, "3-2"); throw new Exception("ambiguous monitor filter"); }
        catch (InvalidOperationException e) { Check(e.Message.Contains("multiple hubs"), "ambiguous port diagnosis"); }
        try { UsbExport.Unique(devices, "9-8"); throw new Exception("absent device"); }
        catch (InvalidOperationException e) { Check(e.Message.Contains("present"), "unplug diagnosis"); }
    }

    static byte[] Configuration()
    {
        byte[] cfg = { 9,2,0,0,3,1,0,128,50,
            9,4,0,0,1,2,2,1,0, 5,36,6,0,1, 7,5,0x82,3,8,0,16,
            9,4,1,0,2,10,0,0,0, 7,5,0x01,2,64,0,0, 7,5,0x81,2,64,0,0,
            9,4,2,0,2,255,0,0,0, 7,5,0x03,2,64,0,0, 7,5,0x83,2,64,0,0 };
        cfg[2] = (byte)cfg.Length;
        return cfg;
    }
    static void Serial()
    {
        // Real 3-interface configuration. This CDC data interface repeats the ACM subclass.
        byte[] composite = {
            9,2,98,0,3,1,0,192,250, 8,11,0,2,2,2,0,0,
            9,4,0,0,1,2,2,0,0, 5,36,0,16,1, 4,36,2,2, 5,36,6,0,1, 5,36,1,3,1, 7,5,130,3,64,0,1,
            9,4,1,0,2,10,2,0,0, 7,5,1,2,64,0,1, 7,5,129,2,64,0,1,
            9,4,2,0,2,255,255,1,0, 7,5,2,2,64,0,1, 7,5,131,2,64,0,1 };
        var port = UsbExport.SerialEndpoint.Parse(composite);
        Check(port != null && port.Number == 1 && port.PacketSize == 64, "serial + JTAG composite");
        byte[] cfg = Configuration();
        var serial = UsbExport.SerialEndpoint.Parse(cfg);
        Check(serial != null && serial.Number == 1 && serial.PacketSize == 64 && serial.Configuration == 1,
              "only CDC data IN, not the notification or vendor interface");
        foreach (int idx in new int[] { 2, 14, 15, 18, 20, 22, 33, 35, 36, 48, 49, 50 })
        {
            byte[] invalid = (byte[])cfg.Clone(); invalid[idx] ^= 1;
            Check(UsbExport.SerialEndpoint.Parse(invalid) == null, "ambiguous descriptor at " + idx);
        }
        cfg[cfg.Length - 5] = 0x81;
        Check(UsbExport.SerialEndpoint.Parse(cfg) == null, "overlapping vendor endpoint");
        byte[] buf = new byte[4096]; int actual;
        int calls = 0;
        using (var ready = new ManualResetEvent(false))
        using (var input = new UsbExport.SerialInput(64, delegate(CancellationToken token) {
            int n = Interlocked.Increment(ref calls);
            if (n == 9) ready.Set();
            if (n > 8) { token.WaitHandle.WaitOne(); token.ThrowIfCancellationRequested(); }
            var bytes = new byte[14]; bytes[0] = (byte)n;
            return new UsbExport.SerialInput.Packet { Data = bytes };
        }))
        {
            // No second remote request until the entire burst has already arrived locally.
            Check(ready.WaitOne(2000), "burst must not wait for network round trips");
            for (int i = 1; i <= 8; i++)
                Check(input.Read(buf, false, CancellationToken.None, out actual) == 0 && actual == 14 && buf[0] == i,
                      "preserve all eight short replies in order");
        }
        calls = 0;
        using (var full = new ManualResetEvent(false))
        using (var input = new UsbExport.SerialInput(64, delegate(CancellationToken token) {
            if (Interlocked.Increment(ref calls) == 17) full.Set();
            return new UsbExport.SerialInput.Packet { Data = new byte[14] };
        }))
        {
            Check(full.WaitOne(2000) && calls == 17, "bounded local window");
        }
        Check(calls == 17, "stop producer blocked by backpressure");
        int[] sizes = {64,64,0,14,64,12,64,14};
        int index = 0;
        using (var input = new UsbExport.SerialInput(64, delegate(CancellationToken token) {
            if (index == sizes.Length) { token.WaitHandle.WaitOne(); token.ThrowIfCancellationRequested(); }
            return new UsbExport.SerialInput.Packet { Data = new byte[sizes[index++]] };
        }))
        {
            Check(input.Read(buf, false, CancellationToken.None, out actual) == 0 && actual == 128, "ZLP terminates URB");
            Check(input.Read(buf, true, CancellationToken.None, out actual) == unchecked((uint)-121) && actual == 14, "short-not-ok");
            Check(input.Read(buf, false, CancellationToken.None, out actual) == 0 && actual == 76, "full + short");
            Check(input.Read(new byte[64], false, CancellationToken.None, out actual) == 0 && actual == 64, "exact fill");
            Check(input.Read(new byte[8], false, CancellationToken.None, out actual) == unchecked((uint)-75) && actual == 8, "overflow");
        }
        using (var input = new UsbExport.SerialInput(64, delegate { throw new IOException("unplug"); }))
        {
            try { input.Read(buf, false, CancellationToken.None, out actual); throw new Exception("missing disconnect"); }
            catch (IOException) { }
        }
        using (var input = new UsbExport.SerialInput(64, delegate(CancellationToken token) {
            token.WaitHandle.WaitOne(); throw new OperationCanceledException();
        }))
        using (var cancel = new CancellationTokenSource())
        {
            cancel.CancelAfter(30);
            try { input.Read(buf, false, cancel.Token, out actual); throw new Exception("missing cancellation"); }
            catch (OperationCanceledException) { }
        }
        Console.WriteLine("PASS CDC descriptor, delayed reader 8/8 x 14 bytes, bounds, packet semantics, unplug and cancellation");
    }

    static void Main()
    {
        Serial();
        Check(UsbExport.HostController("USBXHCI") && !UsbExport.HostController("usbip2_ude") &&
              !UsbExport.HostController("vhusb3hc"), "no recursive virtual exports");
        var first = new UsbExport.Receipt("2-5");
        Check(UsbExport.Receipt.Busy("2-5"), "export reserved");
        try { new UsbExport.Receipt("2-5"); throw new Exception("duplicate export"); }
        catch (InvalidOperationException) { }
        first.Dispose();
        using (var second = new UsbExport.Receipt("2-5"))
        {
            UsbExport.Receipt.Wait(first.Id);
            Check(UsbExport.Receipt.Busy("2-5"), "late receipt must not close new lease");
        }

        byte[] filter = UsbExport.Filter(0x303a, 0x1001, 0x0101, 5);
        Check(filter.Length == 312 && filter[4] == 4 && filter[8] == 3 && filter[36] == 3, "filter ABI");
        Check(filter[10] == 58 && filter[11] == 48 && filter[38] == 5 && filter[32] == 1, "port scope");
        Check(UsbExport.HostController("thirdParty", @"PCI\VEN_1234&DEV_0001"), "PCI host with vendor driver");
        Check(!UsbExport.HostController("thirdParty", "PCIVEN_1234"), "controller path requires the bus separator");
        Inventory();
        var failure = new UsbExport.Receipt("2-3") { ExportError = "claim failed" };
        failure.Dispose();
        Check(UsbExport.Receipt.Wait(failure.Id) == "export-error:claim failed", "capture failure without stale lease");
        var lost = new UsbExport.Receipt("2-3") { Error = "restore failed" };
        lost.Dispose();
        try { UsbExport.Receipt.Wait(lost.Id); throw new Exception("cleanup not verified"); }
        catch (InvalidOperationException e) { Check(e.Message == "restore failed", "cleanup error must survive"); }
        byte[] reply = UsbExport.SubmitReply(0x01020304, 0, 18, UInt32.MaxValue);
        Check(reply.Length == 48, "RET_SUBMIT must include the entire union");
        Check(BitConverter.ToString(reply, 0, 8) == "00-00-00-03-01-02-03-04", "command and sequence");
        Check(reply[27] == 18 && reply[32] == 255 && reply[35] == 255, "length and packet count");
        for (int i = 36; i < 48; i++) Check(reply[i] == 0, "reserved bytes");

        using (var stream = new MemoryStream())
        using (var transfers = new UsbExport.Transfers(stream, null))
        {
            var unlink = new byte[48];
            unlink[7] = 12;
            transfers.Unlink(unlink);
            var response = stream.ToArray();
            Check(response.Length == 48 && response[3] == 4 && response[7] == 12 && response[23] == 0,
                  "UNLINK for completed sequence");
            var invalid = new byte[48];
            invalid[19] = 16;
            try { transfers.Submit(invalid); throw new Exception("invalid endpoint accepted"); }
            catch (InvalidDataException) { }
        }
        Console.WriteLine("PASS USB inventory, capture, recovery, response framing and endpoint validation");
    }
}
