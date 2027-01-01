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
        // Arm the verification hook inside Attach: its preflight List must never consume it.
        internal Action OnVerify;
        Action pendingVerification;
        public int Attach(int tcpPort, string busid)
        {
            Rows[7] = new UsbImport.Device { Slot = 7, Host = "127.0.0.1", Service = tcpPort.ToString(), BusId = busid };
            pendingVerification = OnVerify;
            OnVerify = null;
            return 7;
        }
        public IList<UsbImport.Device> List() {
            Action verify = pendingVerification;
            pendingVerification = null; // Detach must run a fresh ownership check.
            if (verify != null) verify();
            return new List<UsbImport.Device>(Rows.Values);
        }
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

            fake.DetachError = 0;
            InvalidOperationException failure = new InvalidOperationException("verification list failed");
            fake.OnVerify = delegate { throw failure; };
            try { UsbImport.Attach(3246, "2-4.1"); throw new Exception("FAIL: verification failure ignored"); }
            catch (InvalidOperationException ex) { Check(ex == failure, "original verification error preserved after successful cleanup"); }
            Check(fake.DetachCalls == 5 && fake.Rows.Count == 0, "exact endpoint is reclaimed after verification failure");
            Throws(delegate { UsbImport.Detach(7); }, "successful cleanup clears ownership");

            fake.KeepSlot = true;
            fake.DetachError = 5;
            fake.OnVerify = delegate { throw new InvalidOperationException("verification list failed"); };
            try { UsbImport.Attach(3247, "2-4.1"); throw new Exception("FAIL: verification and cleanup failures ignored"); }
            catch (InvalidOperationException ex) {
                var both = ex.InnerException as AggregateException;
                Check(both != null && both.InnerExceptions.Count == 2 && both.InnerExceptions[0].Message == "verification list failed", "verification cause is retained");
                Win32Exception cleanup = both.InnerExceptions[1] as Win32Exception;
                Check(cleanup != null && cleanup.NativeErrorCode == 5, "native cleanup failure is surfaced");
            }
            Check(fake.DetachCalls == 6 && fake.Rows[7].Service == "3247", "failed cleanup leaves the slot unresolved");
            fake.KeepSlot = false;
            fake.DetachError = 0;
            UsbImport.Detach(7);
            Check(fake.DetachCalls == 7 && fake.Rows.Count == 0, "explicit recovery rechecks and detaches the owned endpoint");

            fake.OnVerify = delegate { fake.Rows[7].BusId = "9-9"; };
            Throws(delegate { UsbImport.Attach(3248, "2-4.1"); }, "endpoint replacement after attach");
            Throws(delegate { UsbImport.Detach(7); }, "explicit retry still rejects the replacement");
            Check(fake.DetachCalls == 7 && fake.Rows.Count == 1 && fake.Rows[7].BusId == "9-9",
                  "neither automatic cleanup nor manual retry detaches the replacement");
            Console.WriteLine("PASS UsbImport simulated tests (no physical USB access)");
            return 0;
        }
        finally { UsbImport.ResetControllerForTests(); }
    }
}
