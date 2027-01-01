// Compiled into both native hosts. No network entry point and no general-purpose driver installation.
using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;
using System.Runtime.InteropServices;

internal static class Receiver {
#if CLOUDWORK_HUB
    internal static readonly string Payload=Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"windows-usb");
#else
    internal static readonly string Payload=AppDomain.CurrentDomain.BaseDirectory;
#endif
    internal static string Fingerprint(string file){
        using(var hash=System.Security.Cryptography.SHA256.Create())
        using(var input=File.OpenRead(file))return BitConverter.ToString(hash.ComputeHash(input)).Replace("-","").ToLowerInvariant();
    }
    // Local desktop only. An installed older helper can still answer USB/IP probes.
    internal static string ServiceIssue(){
        try{
            string name="CloudWorkUsbHelper.exe";
            string installed=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),"CloudWork",name);
            if(!File.Exists(installed))return "USB 组件未安装";
            if(Fingerprint(installed)!=Fingerprint(Path.Combine(Payload,name)))return "USB 组件版本不匹配";
            using(var service=new System.ServiceProcess.ServiceController("CloudWorkUsbHelper")){
                return service.Status==System.ServiceProcess.ServiceControllerStatus.Running?"":"USB 服务未运行";
            }
        }catch(InvalidOperationException){return "USB 服务未安装";}
        catch(Exception){return "";} // Do not recommend reinstallation on an inconclusive probe.
    }
    static bool Plain(string path){return (File.GetAttributes(path)&FileAttributes.ReparsePoint)==0;}
    const string Hardware=@"ROOT\USBIP_WIN2\UDE";
    const string Marker=@"SOFTWARE\CloudWork\Receiver";
    static Guid usb=new Guid("36fc9e60-c465-11cf-8056-444553540000");
    [StructLayout(LayoutKind.Sequential)] struct Device { public int size; public Guid type; public uint dev; public IntPtr reserved; }
    [DllImport("setupapi.dll",SetLastError=true)] static extern IntPtr SetupDiCreateDeviceInfoList(ref Guid type,IntPtr owner);
    [DllImport("setupapi.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool SetupDiCreateDeviceInfoW(IntPtr set,string name,ref Guid type,string desc,IntPtr owner,uint flags,ref Device dev);
    [DllImport("setupapi.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool SetupDiSetDeviceRegistryPropertyW(IntPtr set,ref Device dev,uint prop,byte[] value,int size);
    [DllImport("setupapi.dll",SetLastError=true)] static extern bool SetupDiCallClassInstaller(uint operation,IntPtr set,ref Device dev);
    [DllImport("setupapi.dll")] static extern bool SetupDiDestroyDeviceInfoList(IntPtr set);
    [DllImport("setupapi.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool SetupCopyOEMInfW(string inf,string dir,uint type,uint flags,StringBuilder dest,int count,out int size,out IntPtr part);
    [DllImport("newdev.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool UpdateDriverForPlugAndPlayDevicesW(IntPtr owner,string id,string inf,uint flags,out bool reboot);
    static readonly string[] files={"usbip2_ude.inf","usbip2_ude.cat","usbip2_ude.sys"};
    static readonly string[] hashes={"1ae9e8dc497929de1a6be1291ae1dca6a19e7fd6c0351e8c266f65dd91f15073","84dd6cc5985857adf1514a9ee202210ff3ee1384c9be40fd49d6810e23e25f3a","abd4fc43dce40e027e4acc884cbfe92433e026206f6565c5ee5284a39441169a"};
    static bool Verified(string dir){
        if(!Plain(dir))return false;
        for(int i=0;i<files.Length;i++){
            string path=Path.Combine(dir,files[i]);
            if(!File.Exists(path)||!Plain(path)||Fingerprint(path)!=hashes[i])return false;
        }
        return true;
    }
    static string Stored(){
        foreach(string dir in Directory.GetDirectories(Path.Combine(Environment.SystemDirectory,@"DriverStore\FileRepository"),"usbip2_ude.inf_amd64_*"))
            if(Verified(dir))return Path.Combine(dir,files[0]);
        return null;
    }
    static string Stage(){
        string inf=Stored();if(inf!=null)return inf;
        // Never install from a user-writable directory. Verify the private copy before staging.
        string source=Path.Combine(Payload,@"usbip\Drivers");
        if(!Verified(source))return null;
        string temp=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),"CloudWork-UDE-"+Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(temp);
        try{
            foreach(string file in files)File.Copy(Path.Combine(source,file),Path.Combine(temp,file));
            if(!Verified(temp))return null;
            int size;IntPtr part;var result=new StringBuilder(1024);
            if(!SetupCopyOEMInfW(Path.Combine(temp,files[0]),temp,1,0,result,result.Capacity,out size,out part))return null;
            return Stored();
        }finally{foreach(string file in files)File.Delete(Path.Combine(temp,file));Directory.Delete(temp);}
    }
    static bool Existing(){
        using(var root=Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Enum\ROOT\USB")){
            if(root==null)return false;
            foreach(string name in root.GetSubKeyNames())using(var dev=root.OpenSubKey(name)){
                if(dev==null)return true;
                foreach(var id in dev.GetValue("HardwareID") as string[]??new string[0])
                    if(String.Equals(id,Hardware,StringComparison.OrdinalIgnoreCase))return true;
            }
        }
        return false;
    }
    static int Bind(){
        using(var mutex=new Mutex(false,@"Global\CloudWorkUsbHelper.Install")){
            if(!mutex.WaitOne(0))return 7;
            try{
                if(Existing())return 10;
                using(var state=Registry.LocalMachine.CreateSubKey(Marker)){
                    if(state.GetValue("Pending")!=null)return 11;
                    string inf=Stage();if(inf==null)return 12;
                    IntPtr set=SetupDiCreateDeviceInfoList(ref usb,IntPtr.Zero);
                    if(set==new IntPtr(-1))return 13;
                    try{
                        var dev=new Device{size=Marshal.SizeOf(typeof(Device))};
                        byte[] data=Encoding.Unicode.GetBytes(Hardware+"\0\0");
                        if(!SetupDiCreateDeviceInfoW(set,"USB",ref usb,null,IntPtr.Zero,1,ref dev)||
                            !SetupDiSetDeviceRegistryPropertyW(set,ref dev,1,data,data.Length))return 14;
                        // Persist before registering. Never repeat a failed or interrupted kernel transition.
                        state.SetValue("Pending",DateTime.UtcNow.ToString("o"));state.Flush();
                        if(!SetupDiCallClassInstaller(0x19,set,ref dev))return 15;
                        bool reboot;
                        if(!UpdateDriverForPlugAndPlayDevicesW(IntPtr.Zero,Hardware,inf,4,out reboot))return 16;
                        state.DeleteValue("Pending");return reboot?17:0;
                    }finally{SetupDiDestroyDeviceInfoList(set);}
                }
            }finally{mutex.ReleaseMutex();}
        }
    }
    public static int Run(string mode){
        try{
            if(mode=="--receiver-check")return Existing()?10:Stored()==null?12:0;
            if(mode=="--receiver-admin"){
                var user=new System.Security.Principal.WindowsPrincipal(System.Security.Principal.WindowsIdentity.GetCurrent());
                return user.IsInRole(System.Security.Principal.WindowsBuiltInRole.Administrator)?Bind():5;
            }
            if(Existing())return 10;
            using(var state=Registry.LocalMachine.OpenSubKey(Marker))if(state!=null&&state.GetValue("Pending")!=null)return 11;
            using(var elevated=Process.Start(new ProcessStartInfo(Application.ExecutablePath,"--receiver-admin"){
                WorkingDirectory=Environment.SystemDirectory,UseShellExecute=true,Verb="runas"})) { elevated.WaitForExit();return elevated.ExitCode; }
        }catch(System.ComponentModel.Win32Exception e){return e.NativeErrorCode==1223?3:1;}catch{return 1;}
    }
}
