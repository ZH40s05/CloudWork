// Compile with the helper sources, pinned hashes and /main:UsbExportTests. No hardware required.
using System;
using System.IO;
using System.Collections.Generic;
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
            string hint = i == services.Length ? "shared" : i == 0 || i == 5 ? "known-driver" : "unverified";
            Check((string)row["Compatibility"] == hint, "advisory driver classification: " + i);
            Check(UsbExport.Unique(devices, (string)row["BusId"]) == devices[i], "eligible regardless of driver: " + i);
        }
        Check(((string)rows[6]["Description"]).Contains("HidUsb"), "older endpoints also see composite information");
        try { UsbExport.Unique(devices, "7-8"); throw new Exception("recursive virtual export"); }
        catch (InvalidOperationException e) { Check(e.Message.Contains("physical"), "physical provenance"); }
        devices.Add(new UsbExport.Dev { Physical = true, BusId = "9-2", Port = 2, Vendor = 123, Product = 478 });
        try { UsbExport.Unique(devices, "3-2"); throw new Exception("ambiguous monitor filter"); }
        catch (InvalidOperationException e) { Check(e.Message.Contains("multiple hubs"), "ambiguous port diagnosis"); }
        try { UsbExport.Unique(devices, "9-8"); throw new Exception("absent device"); }
        catch (InvalidOperationException e) { Check(e.Message.Contains("present"), "unplug diagnosis"); }
    }

    static void Main()
    {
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
