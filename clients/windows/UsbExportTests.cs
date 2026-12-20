// Compile with the helper sources, pinned hashes and /main:UsbExportTests. No hardware required.
using System;
using System.IO;

static class UsbExportTests
{
    static void Check(bool ok, string message)
    {
        if (!ok) throw new Exception(message);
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
        Check(UsbExport.AllowedFunction("USBSer") && !UsbExport.AllowedFunction("HidUsb") &&
              !UsbExport.AllowedFunction("USBSTOR"), "native capture scope");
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
        Console.WriteLine("PASS USB/IP response framing and endpoint validation");
    }
}
