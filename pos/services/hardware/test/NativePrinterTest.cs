using System;
using System.Collections.Generic;
using Cassidys;
class NativePrinterTest {
  sealed class Fake : IPrintApi {
    public string fail; public bool shortWrite;
    public List<string> calls = new List<string>();
    void Step(string name) { calls.Add(name); if (fail == name) throw new System.ComponentModel.Win32Exception(5); }
    public IntPtr Open(string queue) { Step("Open"); return new IntPtr(1); }
    public uint StartDoc(IntPtr h, string name) { if (name != "Cassidys job-1") throw new Exception("job ID"); Step("StartDoc"); return 42; }
    public void StartPage(IntPtr h) { Step("StartPage"); }
    public uint Write(IntPtr h, byte[] bytes) { Step("Write"); if (bytes.Length != 3 || bytes[2] != 255) throw new Exception("bytes"); return shortWrite ? 1u : 3u; }
    public void EndPage(IntPtr h) { Step("EndPage"); }
    public void EndDoc(IntPtr h) { Step("EndDoc"); }
    public void Abort(IntPtr h) { Step("Abort"); }
    public void Close(IntPtr h) { Step("Close"); }
  }
  static PrintResult Run(Fake fake) { return RawPrinter.Send("Test", "job-1", new byte[] { 0, 27, 255 }, fake); }
  static void Assert(bool ok) { if (!ok) throw new Exception("Native assertion failed"); }
  public static void Main() {
    var good = new Fake(); var result = Run(good);
    Assert(result.ok && result.jobId == 42 && String.Join(",", good.calls) == "Open,StartDoc,StartPage,Write,EndPage,EndDoc,Close");
    foreach (var step in new[] { "Open", "StartDoc", "StartPage", "Write", "EndPage", "EndDoc" }) {
      var fake = new Fake { fail = step }; result = Run(fake);
      Assert(!result.ok && result.code == "WIN32_5");
      Assert(result.phase == (step == "Open" || step == "StartDoc" || step == "StartPage" ? "before-write" : "after-write"));
      Assert(fake.calls.Contains("Close") == (step != "Open"));
      Assert(fake.calls.Contains("Abort") == (step != "Open" && step != "StartDoc"));
    }
    var partial = new Fake { shortWrite = true }; result = Run(partial);
    Assert(!result.ok && result.phase == "after-write" && result.code == "WINDOWS_SHORT_WRITE" && partial.calls.Contains("Abort"));
    Console.WriteLine("8 native scenarios passed");
  }
}
