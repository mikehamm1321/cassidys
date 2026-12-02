using System;
using System.Runtime.InteropServices;
using System.Web.Script.Serialization;

namespace Cassidys {
  public interface IPrintApi {
    IntPtr Open(string queue); uint StartDoc(IntPtr handle, string name);
    void StartPage(IntPtr handle); uint Write(IntPtr handle, byte[] bytes);
    void EndPage(IntPtr handle); void EndDoc(IntPtr handle);
    void Abort(IntPtr handle); void Close(IntPtr handle);
  }
  public sealed class PrintResult {
    public bool ok; public string phase = "before-write"; public string code;
    public uint jobId; public uint status;
  }
  // Only this fixed helper imports native printing. No payload is executable code.
  public static class RawPrinter {
    public sealed class Request { public string mode; public string queue; public string bytes; public string jobId; }
    public static void Main(string[] args) {
      var json = new JavaScriptSerializer { MaxJsonLength = 16000000 };
      if (args.Length == 1 && args[0] == "--check") { Console.WriteLine("{\"ok\":true}"); return; }
      PrintResult result;
      try {
        var request = json.Deserialize<Request>(Console.In.ReadToEnd());
        if (request.mode == "status") result = Status(request.queue);
        else if (request.mode == "send") result = Send(request.queue, request.jobId, Convert.FromBase64String(request.bytes));
        else throw new ArgumentException();
      } catch { result = new PrintResult { code = "WINDOWS_INVALID_REQUEST" }; }
      Console.WriteLine(json.Serialize(result));
    }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct DocInfo { [MarshalAs(UnmanagedType.LPWStr)] public string name;
      [MarshalAs(UnmanagedType.LPWStr)] public string output;
      [MarshalAs(UnmanagedType.LPWStr)] public string datatype; }
    [DllImport("winspool.drv", EntryPoint="OpenPrinterW", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool Open(string name, out IntPtr handle, IntPtr defaults);
    [DllImport("winspool.drv", EntryPoint="StartDocPrinterW", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern uint StartDoc(IntPtr handle, uint level, ref DocInfo info);
    [DllImport("winspool.drv", EntryPoint="StartPagePrinter", SetLastError=true)] static extern bool StartPage(IntPtr handle);
    [DllImport("winspool.drv", EntryPoint="WritePrinter", SetLastError=true)] static extern bool Write(IntPtr handle, byte[] bytes, uint count, out uint written);
    [DllImport("winspool.drv", EntryPoint="EndPagePrinter", SetLastError=true)] static extern bool EndPage(IntPtr handle);
    [DllImport("winspool.drv", EntryPoint="EndDocPrinter", SetLastError=true)] static extern bool EndDoc(IntPtr handle);
    [DllImport("winspool.drv", EntryPoint="AbortPrinter", SetLastError=true)] static extern bool Abort(IntPtr handle);
    [DllImport("winspool.drv", EntryPoint="ClosePrinter", SetLastError=true)] static extern bool Close(IntPtr handle);
    [DllImport("winspool.drv", EntryPoint="GetPrinterW", SetLastError=true)] static extern bool Get(IntPtr handle, uint level, out uint status, uint size, out uint needed);
    static void Check(bool success) { if (!success) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error()); }
    static void Failure(PrintResult result, Exception error) {
      var native = error as System.ComponentModel.Win32Exception;
      result.code = native == null ? "WINDOWS_NATIVE_FAILURE" : "WIN32_" + native.NativeErrorCode;
    }
    sealed class NativeApi : IPrintApi {
      public IntPtr Open(string queue) { IntPtr handle; Check(RawPrinter.Open(queue, out handle, IntPtr.Zero)); return handle; }
      public uint StartDoc(IntPtr handle, string name) { var info = new DocInfo { name = name, datatype = "RAW", output = null }; var job = RawPrinter.StartDoc(handle, 1, ref info); Check(job != 0); return job; }
      public void StartPage(IntPtr handle) { Check(RawPrinter.StartPage(handle)); }
      public uint Write(IntPtr handle, byte[] bytes) { uint written; Check(RawPrinter.Write(handle, bytes, (uint)bytes.Length, out written)); return written; }
      public void EndPage(IntPtr handle) { Check(RawPrinter.EndPage(handle)); }
      public void EndDoc(IntPtr handle) { Check(RawPrinter.EndDoc(handle)); }
      public void Abort(IntPtr handle) { RawPrinter.Abort(handle); }
      public void Close(IntPtr handle) { RawPrinter.Close(handle); }
    }
    public static PrintResult Send(string queue, string jobId, byte[] bytes) { return Send(queue, jobId, bytes, new NativeApi()); }
    public static PrintResult Send(string queue, string jobId, byte[] bytes, IPrintApi api) {
      var result = new PrintResult(); IntPtr handle = IntPtr.Zero; bool document = false;
      try {
        if (String.IsNullOrWhiteSpace(queue) || queue.IndexOf('\0') >= 0 || String.IsNullOrWhiteSpace(jobId) || bytes == null || bytes.Length == 0) throw new ArgumentException();
        handle = api.Open(queue);
        result.jobId = api.StartDoc(handle, "Cassidys " + jobId); document = true;
        api.StartPage(handle);
        result.phase = "after-write";
        uint written = api.Write(handle, bytes);
        if (written != bytes.Length) { result.code = "WINDOWS_SHORT_WRITE"; return result; }
        api.EndPage(handle); api.EndDoc(handle); document = false; result.ok = true;
      } catch (Exception error) { Failure(result, error); }
      finally { if (handle != IntPtr.Zero) { if (document) api.Abort(handle); api.Close(handle); } }
      return result;
    }
    public static PrintResult Status(string queue) {
      var result = new PrintResult(); IntPtr handle = IntPtr.Zero;
      try { Check(Open(queue, out handle, IntPtr.Zero)); uint needed, status;
        Check(Get(handle, 6, out status, 4, out needed)); result.status = status; result.ok = true;
      } catch (Exception error) { Failure(result, error); }
      finally { if (handle != IntPtr.Zero) Close(handle); }
      return result;
    }
  }
}
