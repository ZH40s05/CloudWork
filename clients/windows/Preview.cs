// One-shot CloudWork preview helper. Only the local worker owns the control pipe.
// .NET Framework x64, C# 5. COM pointers belong to the capture thread only.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

internal static unsafe partial class Preview {
    const int Limit=1048576;
    static int requestKey;
    static long slowUntil;
    static readonly IntPtr Nil=IntPtr.Zero;
    static readonly Stopwatch Clock=Stopwatch.StartNew();
    static uint sequence;

    // Slots below follow the Windows SDK COM vtables; this program is x64 only.
    static T Method<T>(IntPtr obj,int slot) where T:class {
        if(obj==Nil)throw new InvalidOperationException();
        IntPtr method=Marshal.ReadIntPtr(Marshal.ReadIntPtr(obj),IntPtr.Size*slot);
        return (T)(object)Marshal.GetDelegateForFunctionPointer(method,typeof(T));
    }
    static void Check(int result){if(result<0)Marshal.ThrowExceptionForHR(result);}
    static void Release(ref IntPtr obj){if(obj!=Nil){Marshal.Release(obj);obj=Nil;}}
    delegate int Simple(IntPtr obj);
    delegate int GetPointer(IntPtr obj,out IntPtr result);
    delegate int TakePointer(IntPtr obj,IntPtr arg);
    delegate int GetStream(IntPtr obj,int index,out IntPtr result);

    [DllImport("ole32.dll")] static extern int CoInitializeEx(IntPtr unused,int flags);
    [DllImport("ole32.dll")] static extern void CoUninitialize();
    [DllImport("ole32.dll")] static extern int CoCreateInstance(ref Guid cls,IntPtr outer,int context,ref Guid iid,out IntPtr result);
    [DllImport("mfplat.dll")] static extern int MFStartup(int version,int flags);
    [DllImport("mfplat.dll")] static extern int MFShutdown();
    [DllImport("mfplat.dll")] static extern int MFCreateMediaType(out IntPtr type);
    [DllImport("mfplat.dll")] static extern int MFCreateSample(out IntPtr sample);
    [DllImport("mfplat.dll")] static extern int MFCreateMemoryBuffer(int capacity,out IntPtr buffer);

    sealed class Encoder : IDisposable {
        [StructLayout(LayoutKind.Sequential)] struct OutputInfo { public int flags,size,alignment; }
        [StructLayout(LayoutKind.Sequential)] struct Output { public int stream; public IntPtr sample; public int status; public IntPtr events; }
        [StructLayout(LayoutKind.Explicit,Size=24)] struct Variant { [FieldOffset(0)]public ushort vt; [FieldOffset(8)]public int number; }
        delegate int Set32(IntPtr obj,ref Guid key,int value);
        delegate int Set64(IntPtr obj,ref Guid key,long value);
        delegate int SetGuid(IntPtr obj,ref Guid key,ref Guid value);
        delegate int SetVariant(IntPtr obj,ref Guid key,ref Variant value);
        delegate int GetBlob(IntPtr obj,ref Guid key,out IntPtr bytes,out int length);
        delegate int SetType(IntPtr obj,int stream,IntPtr type,int flags);
        delegate int GetOutputInfo(IntPtr obj,int stream,out OutputInfo info);
        delegate int Message(IntPtr obj,int message,IntPtr param);
        delegate int ProcessOutput(IntPtr obj,int flags,int count,ref Output output,out int status);
        delegate int Lock(IntPtr obj,out IntPtr data,out int capacity,out int length);
        delegate int SetLength(IntPtr obj,int value);
        delegate int SetTime(IntPtr obj,long value);
        IntPtr mft;
        int capacity;
        long duration,pts;
        byte[] sps,pps;
        public void Dispose(){Release(ref mft);}
        static void Attr(IntPtr obj,string name,int value){
            Guid key=new Guid(name);Check(Method<Set32>(obj,21)(obj,ref key,value));
        }
        static void Pair(IntPtr obj,string name,int a,int b){
            Guid key=new Guid(name);Check(Method<Set64>(obj,22)(obj,ref key,((long)a<<32)|(uint)b));
        }
        static void TypeId(IntPtr obj,string name,string value){
            Guid key=new Guid(name),guid=new Guid(value);Check(Method<SetGuid>(obj,24)(obj,ref key,ref guid));
        }
        static void Option(IntPtr api,string name,ushort vt,int value){
            Guid key=new Guid(name);var v=new Variant{vt=vt,number=value};
            // Optional ICodecAPI hints. Baseline itself excludes B slices.
            Method<SetVariant>(api,9)(api,ref key,ref v);
        }
        void Format(bool output,int w,int h,int fps,int bitrate){
            IntPtr type;Check(MFCreateMediaType(out type));
            try{
                TypeId(type,"48eba18e-f8c9-4687-bf11-0a74c9f96a8f","73646976-0000-0010-8000-00aa00389b71");
                TypeId(type,"f7e34c9a-42e8-4714-b74b-cb29d72c35e5",(output?"34363248":"3231564e")+"-0000-0010-8000-00aa00389b71");
                Pair(type,"1652c33d-d6b2-4012-b834-72030849a37d",w,h);
                Pair(type,"c459a2e8-3d2c-4e44-b132-fee5156c7bb0",fps,1);
                Pair(type,"c6376a1e-8d0a-4027-be45-6d9a0ad39bb6",1,1);
                Attr(type,"e2724bb8-e676-4806-b4b2-a8d6efb44ccd",2); // progressive
                if(output){
                    Attr(type,"20332624-fb0d-4d9e-bd0d-cbf6786c102e",bitrate);
                    Attr(type,"ad76a80b-2d5c-4e0b-b375-64e520137036",66); // H.264 Baseline
                }else Attr(type,"644b4e48-1e02-4516-b0eb-c01ca9d49ac6",w); // NV12 stride
                Check(Method<SetType>(mft,output?16:15)(mft,0,type,0));
            }finally{Release(ref type);}
        }
        public Encoder(int w,int h,int fps,int bitrate){
            duration=10000000L/fps;
            Guid cls=new Guid("6ca50344-051a-4ded-9779-a43305165e35"),iid=new Guid("bf94c121-5b05-4e6f-8000-ba598961414d");
            Check(CoCreateInstance(ref cls,Nil,1,ref iid,out mft));
            try{
                IntPtr api;Guid codec=new Guid("901db4c7-31ce-41a2-85dc-8fa0bf41b8da");
                if(Marshal.QueryInterface(mft,ref codec,out api)>=0){
                    try{
                        Option(api,"9c27891a-ed7a-40e1-88e8-b22727a024ee",11,-1); // VT_BOOL low latency
                        Option(api,"8d390aac-dc5c-4200-b57f-814d04babab2",19,0); // VT_UI4 no B frames
                    }finally{Release(ref api);}
                }
                Format(true,w,h,fps,bitrate);Format(false,w,h,fps,bitrate);
                OutputInfo info;Check(Method<GetOutputInfo>(mft,7)(mft,0,out info));
                if(info.size<0||info.size>8*Limit)throw new InvalidDataException();
                capacity=Math.Max(info.size,Limit);
                Message msg=Method<Message>(mft,23);
                Check(msg(mft,0x10000000,Nil));Check(msg(mft,0x10000003,Nil));
                ReadHeaders();
            }catch{Dispose();throw;}
        }
        void ReadHeaders(){
            IntPtr type=Nil,blob=Nil;int length;
            Guid sequenceHeader=new Guid("3c036de7-3ad0-4c9e-9216-ee6d6ac21cb3");
            try{
                if(Method<GetStream>(mft,18)(mft,0,out type)<0)return;
                if(Method<GetBlob>(type,16)(type,ref sequenceHeader,out blob,out length)<0||length<5||length>65536)return;
                byte[] bytes=new byte[length];Marshal.Copy(blob,bytes,0,length);
                Inspect(bytes);
            }finally{if(blob!=Nil)Marshal.FreeCoTaskMem(blob);Release(ref type);}
        }
        static IntPtr Sample(int capacity,byte[] input){
            IntPtr sample=Nil,buffer=Nil;
            try{
                Check(MFCreateSample(out sample));Check(MFCreateMemoryBuffer(capacity,out buffer));
                if(input!=null){
                    IntPtr bytes;int max,length;
                    Check(Method<Lock>(buffer,3)(buffer,out bytes,out max,out length));
                    try{Marshal.Copy(input,0,bytes,input.Length);}finally{Check(Method<Simple>(buffer,4)(buffer));}
                    Check(Method<SetLength>(buffer,6)(buffer,input.Length));
                }
                Check(Method<TakePointer>(sample,42)(sample,buffer));return sample;
            }catch{Release(ref sample);throw;}finally{Release(ref buffer);}
        }
        public void Encode(byte[] image,Action<byte[],bool> emit){
            IntPtr sample=Sample(image.Length,image);
            try{
                Check(Method<SetTime>(sample,36)(sample,pts));Check(Method<SetTime>(sample,38)(sample,duration));
                Check(Method<SetType>(mft,24)(mft,0,sample,0));pts+=duration;
            }finally{Release(ref sample);}
            for(;;){
                var outBuf=new Output{sample=Sample(capacity,null)};int flags;
                IntPtr buffer=Nil;
                try{
                    int hr=Method<ProcessOutput>(mft,25)(mft,0,1,ref outBuf,out flags);
                    if(hr==unchecked((int)0xc00d6d72))return; // MF_E_TRANSFORM_NEED_MORE_INPUT
                    Check(hr);Check(Method<GetPointer>(outBuf.sample,41)(outBuf.sample,out buffer));
                    int max,length;IntPtr start;
                    Check(Method<Lock>(buffer,3)(buffer,out start,out max,out length));
                    byte[] bytes;
                    try{
                        if(length<1||length>Limit-20)throw new InvalidDataException();
                        bytes=new byte[length];Marshal.Copy(start,bytes,0,length);
                    }finally{Check(Method<Simple>(buffer,4)(buffer));}
                    int mask=Inspect(bytes);bool key=(mask&(1<<5))!=0;
                    if(key){
                        if(sps==null||pps==null)ReadHeaders();
                        if(sps==null||pps==null)throw new InvalidDataException("missing headers");
                        if((mask&(1<<7))==0||(mask&(1<<8))==0){
                            byte[] complete=new byte[sps.Length+pps.Length+bytes.Length];
                            sps.CopyTo(complete,0);pps.CopyTo(complete,sps.Length);bytes.CopyTo(complete,sps.Length+pps.Length);bytes=complete;
                        }
                    }
                    if(key||(mask&2)!=0)emit(bytes,key);
                }finally{Release(ref buffer);Release(ref outBuf.events);Release(ref outBuf.sample);}
            }
        }
        // Scan a complete Annex B access unit; keep parameter sets for later IDRs.
        int Inspect(byte[] bytes){
            int mask=0,begin=-1,kind=0;
            for(int i=0;i<=bytes.Length;i++){
                int size=0;
                if(i+3<bytes.Length&&bytes[i]==0&&bytes[i+1]==0){
                    if(bytes[i+2]==1)size=3;
                    else if(i+4<bytes.Length&&bytes[i+2]==0&&bytes[i+3]==1)size=4;
                }
                if(size==0&&i!=bytes.Length)continue;
                if(begin>=0&&(kind==7||kind==8)){
                    var set=new byte[i-begin];Buffer.BlockCopy(bytes,begin,set,0,set.Length);
                    if(kind==7)sps=set;else pps=set;
                }
                if(size>0){begin=i;i+=size;kind=bytes[i]&31;mask|=1<<kind;}
            }
            return mask;
        }
    }

    // Capture only the attached primary display on the unlocked interactive desktop.
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(int flags,bool inherit,int access);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr obj,int index,IntPtr data,int size,out int needed);
    [DllImport("wtsapi32.dll",CharSet=CharSet.Unicode)] static extern bool WTSQuerySessionInformation(IntPtr server,int session,int info,out IntPtr data,out int length);
    [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr data);
    static bool Interactive(){
        if(!Environment.UserInteractive)return false;
        IntPtr data;int length;
        if(!WTSQuerySessionInformation(Nil,-1,25,out data,out length))return false; // WTSSessionInfoEx
        try{
            // WTSINFOEXW x64: Level, padding, SessionId, SessionState, SessionFlags.
            if(length<20||Marshal.ReadInt32(data)!=1||Marshal.ReadInt32(data,12)!=0||Marshal.ReadInt32(data,16)!=1)return false;
        }finally{WTSFreeMemory(data);}
        IntPtr desktop=OpenInputDesktop(0,false,1);if(desktop==Nil)return false;
        try{
            char* name=stackalloc char[64];
            return GetUserObjectInformation(desktop,2,(IntPtr)name,128,out length)&&length==16&&
                String.Equals(new string(name,0,7),"Default",StringComparison.OrdinalIgnoreCase);
        }finally{CloseDesktop(desktop);}
    }
    sealed class Duplication : IDisposable {
        [DllImport("d3d11.dll")] static extern int D3D11CreateDevice(IntPtr adapter,int driver,IntPtr software,int flags,IntPtr levels,int count,int version,out IntPtr device,out int level,out IntPtr context);
        [StructLayout(LayoutKind.Sequential)] struct Texture {
            public int width,height,mipLevels,arraySize,format,samples,quality,usage,bind,cpuAccess,misc;
        }
        [StructLayout(LayoutKind.Sequential)] struct Mapped { public IntPtr pixels;public int pitch,depth; }
        delegate int Describe(IntPtr obj,IntPtr desc);
        delegate int Duplicate(IntPtr obj,IntPtr device,out IntPtr duplication);
        delegate int CreateTexture(IntPtr obj,ref Texture desc,IntPtr init,out IntPtr texture);
        delegate int Next(IntPtr obj,int timeout,IntPtr frameInfo,out IntPtr resource);
        delegate void Copy(IntPtr obj,IntPtr dst,IntPtr src);
        delegate int Map(IntPtr obj,IntPtr texture,int sub,int mode,int flags,out Mapped data);
        delegate void Unmap(IntPtr obj,IntPtr texture,int sub);
        IntPtr device,context,staging,dup;
        readonly Rectangle bounds;
        public void Dispose(){Release(ref dup);Release(ref staging);Release(ref context);Release(ref device);}
        public Duplication(Rectangle rect){
            bounds=rect;
            IntPtr dxgi=Nil,adapter=Nil,output=Nil,output1=Nil;
            try{
                int level;Check(D3D11CreateDevice(Nil,1,Nil,32,Nil,0,7,out device,out level,out context));
                Guid iid=new Guid("54ec77fa-1377-44e6-8c32-88fd5f44c84c"); // IDXGIDevice
                Check(Marshal.QueryInterface(device,ref iid,out dxgi));Check(Method<GetPointer>(dxgi,7)(dxgi,out adapter));
                byte* desc=stackalloc byte[96]; // DXGI_OUTPUT_DESC, x64
                for(int i=0;;i++){
                    Check(Method<GetStream>(adapter,7)(adapter,i,out output));
                    Check(Method<Describe>(output,7)(output,(IntPtr)desc));
                    int* r=(int*)(desc+64);
                    if(r[4]!=0&&r[5]==1&&Rectangle.FromLTRB(r[0],r[1],r[2],r[3])==bounds)break;
                    Release(ref output);
                }
                iid=new Guid("00cddea8-939b-4b83-a340-a685226666cc"); // IDXGIOutput1
                Check(Marshal.QueryInterface(output,ref iid,out output1));
                Check(Method<Duplicate>(output1,22)(output1,device,out dup));
                var tex=new Texture{width=rect.Width,height=rect.Height,mipLevels=1,arraySize=1,format=87,samples=1,usage=3,cpuAccess=0x20000};
                Check(Method<CreateTexture>(device,5)(device,ref tex,Nil,out staging));
            }catch{Dispose();throw;}finally{Release(ref output1);Release(ref output);Release(ref adapter);Release(ref dxgi);}
        }
        public bool Capture(Bitmap target){
            byte* info=stackalloc byte[64];IntPtr resource;
            int hr=Method<Next>(dup,8)(dup,0,(IntPtr)info,out resource);
            if(hr==unchecked((int)0x887a0027))return false; // DXGI_ERROR_WAIT_TIMEOUT
            Check(hr);IntPtr source=Nil;
            try{
                Guid iid=new Guid("6f15aaf2-d208-4e89-9ab4-489535d34f9c"); // ID3D11Texture2D
                Check(Marshal.QueryInterface(resource,ref iid,out source));
                Method<Copy>(context,47)(context,staging,source);
                Mapped map;Check(Method<Map>(context,14)(context,staging,0,1,0,out map));
                try{
                    using(var surface=new Bitmap(bounds.Width,bounds.Height,map.pitch,PixelFormat.Format32bppRgb,map.pixels))
                    using(var graphics=Graphics.FromImage(target))graphics.DrawImage(surface,new Rectangle(Point.Empty,target.Size));
                }finally{Method<Unmap>(context,15)(context,staging,0);}
                return true;
            }finally{Release(ref source);Release(ref resource);Check(Method<Simple>(dup,14)(dup));}
        }
    }
    [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr window);
    [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr window,IntPtr dc);
    [DllImport("gdi32.dll")] static extern bool StretchBlt(IntPtr dst,int x,int y,int w,int h,IntPtr src,int sx,int sy,int sw,int sh,int op);
    static void Gdi(Bitmap target,Rectangle source){
        using(var graphics=Graphics.FromImage(target)){
            IntPtr screen=GetDC(Nil);if(screen==Nil)throw new InvalidOperationException();
            try{
                IntPtr dst=graphics.GetHdc();
                try{
                    if(!StretchBlt(dst,0,0,target.Width,target.Height,screen,source.Left,source.Top,source.Width,source.Height,0x00cc0020))throw new InvalidOperationException();
                }finally{graphics.ReleaseHdc(dst);}
            }finally{ReleaseDC(Nil,screen);}
        }
    }
    // Limited-range BT.601; each interleaved UV pair covers a 2x2 luma block.
    static bool ConvertPixels(Bitmap image,byte[] dest){
        int w=image.Width,h=image.Height;bool changed=false;
        var pixels=image.LockBits(new Rectangle(0,0,w,h),ImageLockMode.ReadOnly,PixelFormat.Format32bppRgb);
        try{
            for(int y=0;y<h;y+=2){
                int uv=w*h+y*w/2;
                for(int x=0;x<w;x+=2){
                    int r=0,g=0,b=0;
                    for(int j=0;j<2;j++){
                        byte* p=(byte*)pixels.Scan0+(y+j)*pixels.Stride+x*4;
                        int at=(y+j)*w+x;
                        for(int k=0;k<2;k++,p+=4,at++){
                            int luma=16+((66*p[2]+129*p[1]+25*p[0]+128)>>8);
                            changed|=dest[at]!=luma;dest[at]=(byte)luma;
                            b+=p[0];g+=p[1];r+=p[2];
                        }
                    }
                    int u=128+((-38*r-74*g+112*b+512)>>10),v=128+((112*r-94*g-18*b+512)>>10);
                    changed|=dest[uv]!=u||dest[uv+1]!=v;dest[uv++]=(byte)u;dest[uv++]=(byte)v;
                }
            }
            return changed;
        }finally{image.UnlockBits(pixels);}
    }

    static void Put(byte[] packet,int index,uint n){
        packet[index]=(byte)(n>>24);packet[index+1]=(byte)(n>>16);packet[index+2]=(byte)(n>>8);packet[index+3]=(byte)n;
    }
    static void Write(Stream output,int width,int height,byte[] data,bool key){
        int count=20+data.Length;if(count>Limit)throw new InvalidDataException();
        var header=new byte[24];
        header[0]=(byte)count;header[1]=(byte)(count>>8);header[2]=(byte)(count>>16);
        Put(header,4,0x43575631);header[8]=(byte)(key?1:0);
        header[10]=(byte)(width>>8);header[11]=(byte)width;header[12]=(byte)(height>>8);header[13]=(byte)height;
        Put(header,16,++sequence);Put(header,20,unchecked((uint)Clock.ElapsedMilliseconds));
        output.Write(header,0,24);output.Write(data,0,data.Length);output.Flush();
    }
    static int edge=960;
    static void SetEdge(string value){
        int n=Number(value,640,1920);
        if(n!=640&&n!=960&&n!=1280&&n!=1600&&n!=1920)throw new FormatException();
        Interlocked.Exchange(ref edge,n);
    }
    static int Target(Rectangle rect){
        int max=Math.Max(rect.Width,rect.Height),requested=Interlocked.CompareExchange(ref edge,0,0);
        if(Clock.ElapsedMilliseconds<Interlocked.Read(ref slowUntil))requested=Math.Min(960,requested);
        return Math.Min(max,requested);
    }
    static int Run(bool test,bool hd){
        Rectangle rect=test?(hd?new Rectangle(0,0,1920,1200):new Rectangle(0,0,640,360)):Screen.PrimaryScreen.Bounds;
        if(hd)SetEdge("1920");
        using(Stream output=Console.OpenStandardOutput()){
            int result;
            do{result=CaptureAt(rect,Target(rect),output,test,hd);}while(result==5);
            return result;
        }
    }
    // Rebuild capture and the encoder on a size change; preserve the stream clock and sequence.
    const int NormalFps=12;
    static int Bitrate(int width,int height,int fps){
        return fps==4?220000:Math.Max(500000,Math.Min(4000000,width*height*3/2));
    }
    static int CaptureAt(Rectangle rect,int limit,Stream output,bool test,bool hd){
        double scale=(double)limit/Math.Max(rect.Width,rect.Height);
        int w=(int)Math.Round(rect.Width*scale/2)*2,h=(int)Math.Round(rect.Height*scale/2)*2;
        if(w<16||h<16)return 2;
        var nv12=new byte[w*h*3/2];
        Encoder encoder=null;Duplication dx=null;
        try{
            if(!test&&!SystemInformation.TerminalServerSession){try{dx=new Duplication(rect);}catch(COMException){}}
            using(var image=new Bitmap(w,h,PixelFormat.Format32bppRgb)){
                bool havePixels=false,waiting=true;int fps=NormalFps,attempts=0;
                Action<byte[],bool> emit=delegate(byte[] bytes,bool key){
                    if(waiting&&!key)throw new InvalidDataException("no IDR");
                    if(!test&&!Interactive())throw new UnauthorizedAccessException();
                    Write(output,w,h,bytes,key);waiting=false;
                };
                for(int tick=0;!test||tick<20;tick++){
                    long start=Clock.ElapsedMilliseconds;
                    if(!test&&(!Interactive()||Screen.PrimaryScreen.Bounds!=rect))return 2;
                    if(limit!=Target(rect))return 5;
                    // A transient backlog must not pin the whole session to low quality.
                    int target=start<Interlocked.Read(ref slowUntil)?4:NormalFps;
                    if(Interlocked.Exchange(ref requestKey,0)!=0||fps!=target||encoder==null){
                        if(encoder!=null)encoder.Dispose();
                        int bitrate=Bitrate(w,h,target);
                        fps=target;encoder=new Encoder(w,h,fps,bitrate);waiting=true;attempts=0;
                    }
                    bool updated=false;
                    if(test){
                        using(var g=Graphics.FromImage(image)){g.Clear(Color.Navy);g.FillRectangle(Brushes.Aqua,10+tick*20,50,100,60);}
                        updated=true;
                    }else{
                        if(dx!=null){
                            try{updated=dx.Capture(image);}
                            catch(COMException){dx.Dispose();dx=null;if(!Interactive())return 2;}
                            if(dx!=null&&!updated&&!havePixels&&tick>=3){dx.Dispose();dx=null;}
                        }
                        if(dx==null){Gdi(image,rect);updated=true;}
                    }
                    bool changed=updated&&ConvertPixels(image,nv12);havePixels|=updated;
                    if(havePixels&&(waiting||changed)){
                        encoder.Encode(nv12,emit);
                        if(waiting&&++attempts>=12)throw new InvalidDataException("encoder stalled");
                    }
                    if(hd&&sequence==2)SetEdge("1280");
                    if(hd&&sequence==4)SetEdge("1920");
                    if(test&&sequence>=5)return 0;
                    int delay=(int)(1000/fps-(Clock.ElapsedMilliseconds-start));
                    if(delay>0)Thread.Sleep(delay);
                }
                return 3;
            }
        }finally{if(encoder!=null)encoder.Dispose();if(dx!=null)dx.Dispose();}
    }
    // Win32 INPUT union, x64. Unused time and extra-info fields stay zero.
    [StructLayout(LayoutKind.Explicit,Size=40)] struct Input {
        [FieldOffset(0)]public int type;
        [FieldOffset(8)]public int x; [FieldOffset(12)]public int y;
        [FieldOffset(16)]public int wheel; [FieldOffset(20)]public int mouseFlags;
        [FieldOffset(8)]public ushort vk; [FieldOffset(10)]public ushort scan;
        [FieldOffset(12)]public int keyFlags;
    }
    const int LeftDown=2,LeftUp=4,RightDown=8,RightUp=16,Wheel=0x800;
    const int Extended=1,KeyUp=2,UnicodeKey=4;
    [DllImport("user32.dll")] static extern uint SendInput(uint count,[In] Input[] events,int size);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    static readonly int[] Modifiers={17,18,16};
    static readonly int[] BusyKeys={1,2,4,16,17,18,91,92};
    static readonly UTF8Encoding Utf8=new UTF8Encoding(false,true);
    static int Number(string s,int min,int max){
        int n;
        if(s.Length>5||!int.TryParse(s,NumberStyles.AllowLeadingSign,CultureInfo.InvariantCulture,out n)||
           n<min||n>max||s!=n.ToString(CultureInfo.InvariantCulture))throw new FormatException();
        return n;
    }
    static Input KeyEvent(int vk,bool up){
        bool extended=(vk>=33&&vk<=40)||vk==44||vk==45||vk==46||vk==93||vk==111||vk==144;
        return new Input{type=1,vk=(ushort)vk,keyFlags=(extended?Extended:0)|(up?KeyUp:0)};
    }
    // Absolute moves without VIRTUALDESK target the primary display. Aim at pixel centres.
    static int Centre(int n,int size){
        long px=((long)n*(size-1)+32767)/65535;
        return (int)((px*65536+32768)/size);
    }
    static Input Move(int x,int y,Rectangle rect){
        return new Input{x=Centre(x,rect.Width),y=Centre(y,rect.Height),mouseFlags=0x8001};
    }
    static Input[] ParseInput(string line,Rectangle rect){
        string[] args=line.Split(' ');string op=args[0];
        var batch=new List<Input>();
        if(op=="text"&&args.Length==2){
            string encoded=args[1];if(encoded.Length==0||encoded.Length>120)throw new FormatException();
            byte[] bytes=Convert.FromBase64String(encoded);
            if(Convert.ToBase64String(bytes)!=encoded)throw new FormatException();
            foreach(char c in Utf8.GetString(bytes)){
                if(char.IsControl(c))throw new FormatException();
                batch.Add(new Input{type=1,scan=c,keyFlags=UnicodeKey});
                batch.Add(new Input{type=1,scan=c,keyFlags=UnicodeKey|KeyUp});
            }
        }else if(op=="key"&&args.Length==3){
            int vk=Number(args[1],8,222),mods=Number(args[2],0,7);
            if((vk>=16&&vk<=18)||vk==91||vk==92||(vk>=160&&vk<=165)||
               ((mods&3)==3&&(vk==46||vk==35)))throw new FormatException();
            for(int i=0;i<3;i++)if((mods&(1<<i))!=0)batch.Add(KeyEvent(Modifiers[i],false));
            batch.Add(KeyEvent(vk,false));batch.Add(KeyEvent(vk,true));
            for(int i=2;i>=0;i--)if((mods&(1<<i))!=0)batch.Add(KeyEvent(Modifiers[i],true));
        }else{
            if(args.Length<3)throw new FormatException();
            int x=Number(args[1],0,65535),y=Number(args[2],0,65535);
            batch.Add(Move(x,y,rect));
            if(op=="scroll"&&args.Length==4){
                int ticks=Number(args[3],-5,5);if(ticks==0)throw new FormatException();
                batch.Add(new Input{mouseFlags=Wheel,wheel=120*ticks});
            }else if(op=="drag"&&args.Length==5){
                int dx=Number(args[3],0,65535)-x,dy=Number(args[4],0,65535)-y;
                batch.Add(new Input{mouseFlags=LeftDown});
                for(int i=1;i<=8;i++)batch.Add(Move(x+dx*i/8,y+dy*i/8,rect));
                batch.Add(new Input{mouseFlags=LeftUp});
            }else if((op=="click"||op=="right"||op=="double")&&args.Length==3){
                for(int i=0;i<(op=="double"?2:1);i++){
                    batch.Add(new Input{mouseFlags=op=="right"?RightDown:LeftDown});
                    batch.Add(new Input{mouseFlags=op=="right"?RightUp:LeftUp});
                }
            }else throw new FormatException();
        }
        return batch.ToArray();
    }
    // x64 POINTER_TOUCH_INFO: one bounded contact, primary-screen pixel coordinates.
    [StructLayout(LayoutKind.Explicit,Size=144)] struct Touch {
        [FieldOffset(0)] public uint type; [FieldOffset(4)] public uint id;
        [FieldOffset(12)] public uint flags; [FieldOffset(32)] public int x; [FieldOffset(36)] public int y;
        [FieldOffset(100)] public uint mask; [FieldOffset(104)] public int left; [FieldOffset(108)] public int top;
        [FieldOffset(112)] public int right; [FieldOffset(116)] public int bottom;
    }
    [DllImport("user32.dll",SetLastError=true)] static extern bool InitializeTouchInjection(uint count,uint feedback);
    [DllImport("user32.dll",SetLastError=true)] static extern bool InjectTouchInput(uint count,ref Touch contact);
    static bool touchReady,touching;
    static Touch contact;
    static long lastTouch;
    static readonly object touchLock=new object();
    static readonly System.Threading.Timer expiry=new System.Threading.Timer(delegate{
        lock(touchLock)if(touching&&Clock.ElapsedMilliseconds-lastTouch>=900)EndTouch(true);
    },null,Timeout.Infinite,Timeout.Infinite);
    static Touch PointAt(string line,Rectangle rect){
        string[] parts=line.Split(' ');
        if(parts.Length!=4||parts[0]!="touch")throw new FormatException();
        int phase=Number(parts[1],0,3);
        int x=rect.Left+(int)((Number(parts[2],0,65535)*(long)(rect.Width-1)+32767)/65535);
        int y=rect.Top+(int)((Number(parts[3],0,65535)*(long)(rect.Height-1)+32767)/65535);
        // InitializeTouchInjection(1, ...) reserves only slot zero. ID 1 fails with ERROR_INVALID_PARAMETER.
        return new Touch{type=2,id=0,flags=phase==0?0x10006u:phase==1?0x20006u:phase==2?0x40000u:0x48000u,
            x=x,y=y,mask=4,left=x-2,top=y-2,right=x+2,bottom=y+2};
    }
    static bool Inject(ref Touch t){
        if(InjectTouchInput(1,ref t))return true;
        if(Marshal.GetLastWin32Error()!=21)return false; // ERROR_NOT_READY: same timestamp
        Thread.Sleep(2);return InjectTouchInput(1,ref t);
    }
    static void EndTouch(bool cancel){
        lock(touchLock){
            if(!touching)return;
            // Windows requires UP at exactly the last successfully injected point.
            contact.flags=cancel?0x48000u:0x40000u;
            Inject(ref contact);touching=false;expiry.Change(Timeout.Infinite,Timeout.Infinite);
        }
    }
    static void ApplyTouch(string line,Rectangle rect){
        Touch next=PointAt(line,rect);
        lock(touchLock){
            if(next.flags==0x48000){EndTouch(true);return;}
            if(next.flags==0x10006){
                EndTouch(true);
                foreach(int key in BusyKeys)if(GetAsyncKeyState(key)<0)return;
                if(!touchReady)touchReady=InitializeTouchInjection(1,1);
                if(!touchReady)return;
            }else if(!touching)return;
            bool up=next.flags==0x40000;
            if(up)next.flags=0x20006;
            if(!Inject(ref next)){EndTouch(true);return;}
            contact=next;touching=true;lastTouch=Clock.ElapsedMilliseconds;
            if(up)EndTouch(false);else expiry.Change(1000,Timeout.Infinite);
        }
    }
    static bool ApplyInput(string line,Rectangle rect){
        if(!Interactive()||Screen.PrimaryScreen.Bounds!=rect)return false;
        if(line.StartsWith("touch ",StringComparison.Ordinal)){ApplyTouch(line,rect);return true;}
        Input[] batch=ParseInput(line,rect);
        foreach(int key in BusyKeys)if(GetAsyncKeyState(key)<0)return true;
        // One synchronous insert: no held state across commands and no retry on UIPI denial.
        uint sent=SendInput((uint)batch.Length,batch,40);
        if(sent==0||sent==batch.Length)return true;
        // A short insertion may leave a button/modifier down. Complete releases only.
        var releases=new List<Input>();
        for(int i=(int)sent;i<batch.Length;i++){
            Input e=batch[i];
            if(e.type==1&&(e.keyFlags&KeyUp)!=0){
                for(int j=0;j<sent;j++)if(batch[j].type==1&&batch[j].vk==e.vk&&batch[j].scan==e.scan){
                    releases.Add(e);break;
                }
            }else if((e.mouseFlags==LeftUp||e.mouseFlags==RightUp)&&i==batch.Length-1&&sent>=2)releases.Add(e);
        }
        if(releases.Count>0)SendInput((uint)releases.Count,releases.ToArray(),40);
        return false;
    }
    // Pure parser/layout tests. No desktop, encoder, or input API calls.
    static int InputTest(){
        var rect=new Rectangle(0,0,1920,1080);
        Touch sample=PointAt("touch 0 65535 0",rect);
        if(Marshal.SizeOf(typeof(Touch))!=144||sample.id!=0||sample.mask!=4||sample.x!=1919||sample.y!=0||sample.flags!=0x10006||
           PointAt("touch 2 0 65535",rect).y!=1079)return 4;
        Input[] drag=ParseInput("drag 0 65535 65535 0",rect),key=ParseInput("key 65 5",rect);
        Input[] text=ParseInput("text 5Lit8J+YgA==",rect);
        if(Marshal.SizeOf(typeof(Input))!=40||drag.Length!=11||drag[0].x*1920/65536!=0||
           drag[0].y*1080/65536!=1079||drag[9].x*1920/65536!=1919||drag[9].y*1080/65536!=0||
           drag[1].mouseFlags!=LeftDown||drag[10].mouseFlags!=LeftUp||key.Length!=6||
           key[0].vk!=17||key[1].vk!=16||key[2].vk!=65||key[5].vk!=17||key[5].keyFlags!=KeyUp||
           text.Length!=6||text[0].scan!=0x4e2d||text[5].keyFlags!=(UnicodeKey|KeyUp)||
           ParseInput("click 32768 32768",rect)[0].x*1920/65536!=960||
           ParseInput("double 1 1",rect).Length!=5||ParseInput("right 1 1",rect)[2].mouseFlags!=RightUp||
           ParseInput("scroll 0 1 -5",rect)[1].wheel!=-600)return 4;
        foreach(string invalid in new[]{"click 00 1","click 1 65536","scroll 1 1 0","drag 0 0 1","right +1 2",
            "key 91 0","key 160 1","key 46 3","key 35 7","key 65 8","text ","text /w==","text Cg==",
            "text AB==","text "+new string('Y',124),"key  65 1","drag 1 1 2 -1"}){
            try{ParseInput(invalid,rect);return 4;}catch(FormatException){}catch(DecoderFallbackException){}
        }
        Console.WriteLine("input-test ok");return 0;
    }
    static string Command(Stream input){
        char[] line=new char[125];int count=0;
        for(;;){int ch=input.ReadByte();if(ch==10)return new string(line,0,count);
            if(count==line.Length||ch<32||ch>126)return null;line[count++]=(char)ch;}
    }
    // EOF must also stop a producer blocked writing to a full pipe.
    static void Commands(Stream input,Rectangle rect){
        try{
            for(;;){
                string op=Command(input);
                if(op=="key")Interlocked.Exchange(ref requestKey,1);
                else if(op=="slow")Interlocked.Exchange(ref slowUntil,Clock.ElapsedMilliseconds+20000);
                else if(op!=null&&op.StartsWith("size ",StringComparison.Ordinal))SetEdge(op.Substring(5));
                else if(op==null||op=="stop"||!ApplyInput(op,rect))break;
            }
        }catch(Exception){/* A malformed pipe or inaccessible desktop terminates the session. */}
        EndTouch(true);
        Environment.Exit(0);
    }
    [MTAThread] static int Main(string[] args){
        try{
            if(IntPtr.Size!=8)return 1;
            if(args.Length==1&&args[0]=="--input-test")return InputTest();
            bool hd=args.Length==1&&args[0]=="--hd-test";
            bool test=hd||(args.Length==1&&args[0]=="--self-test");
            if(!test){
                if(args.Length!=0)return 1;
                Stream input=Console.OpenStandardInput();string start=Command(input);
                if(start!=null&&start.StartsWith("start ",StringComparison.Ordinal))SetEdge(start.Substring(6));
                else if(start!="start")return 1;
                SetProcessDPIAware();if(!Interactive())return 2;
                Rectangle rect=Screen.PrimaryScreen.Bounds;
                new Thread(new ThreadStart(delegate{Commands(input,rect);})){IsBackground=true}.Start();
            }
            Check(CoInitializeEx(Nil,0));
            try{Check(MFStartup(0x20070,0));try{return Run(test,hd);}finally{MFShutdown();}}
            finally{CoUninitialize();}
        }catch(Exception e){Console.Error.WriteLine("preview: {0} {1:X8}",e.GetType().Name,e.HResult);return 3;}
    }
}
