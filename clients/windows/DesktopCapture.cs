// Optional Windows.Graphics.Capture reader. Run once, output only to the parent pipe.
// Kept out of the tray process: older WinRT metadata may not even load these types.
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.WindowsRuntime;
using System.Threading;
using Windows.Graphics.Capture;
using Windows.Graphics.DirectX;
using Windows.Graphics.DirectX.Direct3D11;
using Windows.Graphics.Imaging;
using Windows.UI;
using System.IO;
using System.Drawing.Drawing2D;
using System.Diagnostics;
using System.Linq;

static class Capture {
    [ComImport, Guid("3628e81b-3cac-4c60-b7f4-23ce0e0c3356"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface ItemInterop {
        IntPtr CreateForWindow(IntPtr hwnd, ref Guid iid);
        IntPtr CreateForMonitor(IntPtr monitor, ref Guid iid);
    }
    [DllImport("user32.dll")] static extern IntPtr MonitorFromPoint(Point point, uint flags);
    [DllImport("d3d11.dll", PreserveSig=false)]
    static extern void D3D11CreateDevice(IntPtr adapter, int type, IntPtr software, uint flags, IntPtr levels, uint count, uint sdk, out IntPtr device, out int level, IntPtr context);
    [DllImport("d3d11.dll", PreserveSig=false)]
    static extern IntPtr CreateDirect3D11DeviceFromDXGIDevice(IntPtr dxgi);

    static object Take(IntPtr ptr) {
        try { return Marshal.GetObjectForIUnknown(ptr); }
        finally { Marshal.Release(ptr); }
    }
    static GraphicsCaptureItem Primary() {
        var factory=(ItemInterop)WindowsRuntimeMarshal.GetActivationFactory(typeof(GraphicsCaptureItem));
        Guid item=new Guid("79c3f95b-31f7-4ec2-a464-632ef5d30760");
        return (GraphicsCaptureItem)Take(factory.CreateForMonitor(MonitorFromPoint(Point.Empty,1),ref item));
    }
    static IDirect3DDevice Device() {
        IntPtr device,dxgi;int level;
        D3D11CreateDevice(IntPtr.Zero,1,IntPtr.Zero,32,IntPtr.Zero,0,7,out device,out level,IntPtr.Zero);
        Guid iid=new Guid("54ec77fa-1377-44e6-8c32-88fd5f44c84c");
        try { Marshal.ThrowExceptionForHR(Marshal.QueryInterface(device,ref iid,out dxgi)); }
        finally { Marshal.Release(device); }
        try { return (IDirect3DDevice)Take(CreateDirect3D11DeviceFromDXGIDevice(dxgi)); }
        finally { Marshal.Release(dxgi); }
    }

    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd,out uint pid);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr hwnd,uint flags);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);

    static void WriteFrame(Direct3D11CaptureFrame frame,int width,int height,int cap) {
        var copy=SoftwareBitmap.CreateCopyFromSurfaceAsync(frame.Surface,BitmapAlphaMode.Ignore);
        var wait=Stopwatch.StartNew();
        while(copy.Status==Windows.Foundation.AsyncStatus.Started) {
            if(wait.ElapsedMilliseconds>500){copy.Cancel();throw new TimeoutException();}
            Thread.Sleep(2);
        }
        using(var pixels=copy.GetResults())
        using(var source=new Bitmap(width,height,PixelFormat.Format32bppRgb)) {
            if(pixels.PixelWidth!=width || pixels.PixelHeight!=height || pixels.BitmapPixelFormat!=BitmapPixelFormat.Bgra8)
                throw new InvalidDataException();
            var data=new byte[checked(width*height*4)];
            var buffer=new Windows.Storage.Streams.Buffer((uint)data.Length);
            pixels.CopyToBuffer(buffer);
            using(var reader=Windows.Storage.Streams.DataReader.FromBuffer(buffer))reader.ReadBytes(data);
            var bits=source.LockBits(new Rectangle(0,0,width,height),ImageLockMode.WriteOnly,source.PixelFormat);
            try { Marshal.Copy(data,0,bits.Scan0,data.Length); }
            finally { source.UnlockBits(bits); }
            var scale=cap==0?1.0:Math.Min(1.0,(double)cap/Math.Max(width,height));
            int w=Math.Max(1,(int)(width*scale+0.5)),h=Math.Max(1,(int)(height*scale+0.5));
            using(var png=new MemoryStream()) {
                if(w==width && h==height)source.Save(png,ImageFormat.Png);
                else using(var scaled=new Bitmap(w,h,PixelFormat.Format24bppRgb)) {
                    using(var g=Graphics.FromImage(scaled)) {
                        g.InterpolationMode=InterpolationMode.HighQualityBicubic;
                        g.PixelOffsetMode=PixelOffsetMode.Half;
                        g.DrawImage(source,new Rectangle(0,0,w,h));
                    }
                    scaled.Save(png,ImageFormat.Png);
                }
                using(var output=new BinaryWriter(Console.OpenStandardOutput())) {
                    output.Write(width);output.Write(height);
                    png.WriteTo(output.BaseStream);
                }
            }
        }
    }

    static int Read(IntPtr hwnd,uint owner,int cap) {
        SetProcessDpiAwarenessContext(new IntPtr(-4));
        uint pid;
        if(cap<0 || !IsWindowVisible(hwnd) || GetWindowThreadProcessId(hwnd,out pid)==0 || pid!=owner ||
           MonitorFromWindow(hwnd,0)!=MonitorFromPoint(Point.Empty,1))return 1;
        if(!GraphicsCaptureSession.IsSupported())return 2;
        var item=Primary();
        var size=item.Size;
        if(size.Width<=0 || size.Height<=0 || (long)size.Width*size.Height>20000000)return 1;
        using(var device=Device())
        using(var pool=Direct3D11CaptureFramePool.CreateFreeThreaded(device,DirectXPixelFormat.B8G8R8A8UIntNormalized,2,size))
        using(var session=pool.CreateCaptureSession(item)) {
            // WinMD presence alone does not guarantee that the OS enabled this interface.
            var display=(object)session as IDisplayGraphicsCaptureSession;
            if(display==null)return 2;
            session.IsCursorCaptureEnabled=false;
            var overlay=new WindowId { Value=(ulong)hwnd.ToInt64() };
            ulong iteration=display.SetWindowExclusionList(new[]{overlay});
            if(!display.GetWindowExclusionList().Any(id=>id.Value==overlay.Value))return 1;
            session.StartCapture();
            var timer=Stopwatch.StartNew();
            while(timer.ElapsedMilliseconds<500) {
                using(var frame=pool.TryGetNextFrame()) {
                    if(frame==null){Thread.Sleep(5);continue;}
                    if(frame.ConfigurationIteration<iteration)continue;
                    if(frame.ContentSize.Width!=size.Width || frame.ContentSize.Height!=size.Height || !IsWindowVisible(hwnd))return 1;
                    WriteFrame(frame,size.Width,size.Height,cap);
                    return 0;
                }
            }
            return 1;
        }
    }

    [MTAThread] static int Main(string[] args) {
        // 2 = unavailable for this worker lifetime; 1 = transient capture failure.
        try { return Read(new IntPtr(long.Parse(args[0])),uint.Parse(args[1]),int.Parse(args[2])); }
        catch(TypeLoadException){return 2;}
        catch(NotImplementedException){return 2;}
        catch(Exception){return 1;}
    }
}
