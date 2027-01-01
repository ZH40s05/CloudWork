// Compile with Preview.cs and /main:PreviewBench. Never opens a display or an input pipe.
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Threading;

internal static class PreviewBench {
    [MTAThread] static int Main(string[] args){
        return Preview.Measure(args);
    }
}

internal static unsafe partial class Preview {
    internal static int Measure(string[] args){
        if(args.Length!=2)return 1;
        int fps=int.Parse(args[0]);string scene=args[1];
        if((fps!=8&&fps!=NormalFps)||(scene!="still"&&scene!="scroll"&&scene!="drag"))return 1;
        const int w=1280,h=800,seconds=3;
        Check(CoInitializeEx(Nil,0));
        try{
            Check(MFStartup(0x20070,0));
            try{
                using(var image=new Bitmap(w,h,PixelFormat.Format32bppRgb))
                using(var g=Graphics.FromImage(image))
                using(var font=new Font(FontFamily.GenericMonospace,14))
                using(var output=Console.OpenStandardOutput())
                using(var enc=new Encoder(w,h,fps,Bitrate(w,h,fps))){
                    var pixels=new byte[w*h*3/2];
                    int tick=0;long origin=Clock.ElapsedMilliseconds;
                    Console.Error.WriteLine(DateTime.UtcNow.Ticks/10000L-62135596800000L);
                    bool waiting=true;
                    Action<byte[],bool> emit=delegate(byte[] bytes,bool key){
                        if(waiting&&!key)throw new InvalidDataException();
                        Write(output,w,h,bytes,key);waiting=false;
                    };
                    for(;tick<seconds*fps;tick++){
                        long due=origin+tick*1000/fps;
                        int delay=(int)(due-Clock.ElapsedMilliseconds);
                        if(delay>0)Thread.Sleep(delay);
                        g.Clear(Color.FromArgb(20,26,36));
                        int top=scene=="scroll"?tick*192/fps:0;
                        for(int line=top/26;line<=top/26+h/26+1;line++)
                            g.DrawString(string.Format("{0,4}   const value = transform(records[index], options);",line),
                                font,line%3==0?Brushes.LightBlue:Brushes.WhiteSmoke,22,line*26-top);
                        if(scene=="drag")g.FillRectangle(Brushes.SteelBlue,tick*240/fps,240,416,340);
                        // Flip a synthetic marker every 207 ms, independent of the sampling rate.
                        int marker=(int)((Clock.ElapsedMilliseconds-origin)/207);
                        if(scene!="still")for(int bit=0;bit<4;bit++){
                            g.FillRectangle((marker&(1<<bit))!=0?Brushes.White:Brushes.Black,1180,bit*24,100,24);
                        }
                        if(ConvertPixels(image,pixels)||waiting)enc.Encode(pixels,emit);
                    }
                    Console.Error.WriteLine(origin);
                    return waiting?2:0;
                }
            }finally{MFShutdown();}
        }finally{CoUninitialize();}
    }
}
