// Standalone simulation tests. Compile with UsbImport.cs; never loads the VHCI driver or accesses USB hardware.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Text.RegularExpressions;

internal static class UsbImportTests
{
    sealed class Fake : UsbImport.IController
    {
        internal readonly Dictionary<int, UsbImport.Device> Rows = new Dictionary<int, UsbImport.Device>();
        internal int DetachCalls;
        internal int DetachError;
        internal bool KeepSlot;
        public int Attach(int tcpPort, string busid)
        {
            Rows[7] = new UsbImport.Device { Slot = 7, Host = "127.0.0.1", Service = tcpPort.ToString(), BusId = busid };
            return 7;
        }
        public IList<UsbImport.Device> List() { return new List<UsbImport.Device>(Rows.Values); }
        public void Detach(int slot)
        {
            DetachCalls++;
            if (!KeepSlot) Rows.Remove(slot);
            if (DetachError != 0) throw new Win32Exception(DetachError);
        }
    }
    static void Check(bool value, string message) { if (!value) throw new Exception("FAIL: " + message); }
    static void Throws(Action action, string message)
    {
        try { action(); } catch (ArgumentException) { return; } catch (InvalidOperationException) { return; }
        throw new Exception("FAIL: expected rejection: " + message);
    }
    public static int Main()
    {
        Fake fake = new Fake(); UsbImport.SetControllerForTests(fake);
        try
        {
            Throws(delegate { UsbImport.Attach(0, "1-2"); }, "invalid TCP port");
            Throws(delegate { UsbImport.Attach(5555, "1-2;shutdown"); }, "busid injection");
            Check(fake.Rows.Count == 0, "validation does not attach");
            string slot = UsbImport.Attach(3242, "2-4.1");
            Check(slot == "7", "slot is returned as invariant decimal");
            string ports = UsbImport.Ports();
            Check(Regex.IsMatch(ports, @"(?m)^Port 7:\r?\n\s*-> usbip://127\.0\.0\.1:3242/2-4\.1\r?$"), "manager-compatible Ports format");
            Throws(delegate { UsbImport.Detach(8); }, "foreign slot cannot be detached");
            Check(fake.DetachCalls == 0, "foreign slot causes no detach call");
            fake.Rows[7].BusId = "9-9";
            Throws(delegate { UsbImport.Detach(7); }, "changed endpoint cannot be detached");
            Check(fake.DetachCalls == 0, "mismatched endpoint causes no detach call");
            fake.Rows[7].BusId = "2-4.1";
            UsbImport.Detach(7);
            Check(fake.DetachCalls == 1 && fake.Rows.Count == 0, "exact owned lease detached");
            Throws(delegate { UsbImport.Detach(7); }, "lease is single-use");

            UsbImport.Attach(3243, "2-4.1");
            fake.Rows.Clear(); // Relay closed before manager requested ports; no explicit detach.
            Check(UsbImport.Ports() == String.Empty, "automatic unplug removes port");
            Check(UsbImport.Attach(3244, "2-4.1") == "7", "vacant slot can be reused");
            fake.DetachError = 1167; // ERROR_DEVICE_NOT_CONNECTED between List and PLUGOUT.
            UsbImport.Detach(7);
            Check(fake.DetachCalls == 2, "confirmed automatic unplug does not retry");
            Throws(delegate { UsbImport.Detach(7); }, "automatic unplug clears ownership");

            UsbImport.Attach(3245, "2-4.1");
            fake.KeepSlot = true;
            try { UsbImport.Detach(7); throw new Exception("FAIL: occupied slot reported released"); }
            catch (Win32Exception ex) { Check(ex.NativeErrorCode == 1167, "occupied slot error preserved"); }
            fake.KeepSlot = false;
            fake.DetachError = 5;
            try { UsbImport.Detach(7); throw new Exception("FAIL: access denied suppressed"); }
            catch (Win32Exception ex) { Check(ex.NativeErrorCode == 5, "other error preserved even if slot disappears"); }
            UsbImport.Detach(7);
            Check(fake.DetachCalls == 4, "missing slot does not receive another plugout");
            Console.WriteLine("PASS UsbImport simulated tests (no physical USB access)");
            return 0;
        }
        finally { UsbImport.ResetControllerForTests(); }
    }
}
