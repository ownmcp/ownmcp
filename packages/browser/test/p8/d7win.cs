using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class D7Win
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct StartupInfo
    {
        public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }
    [StructLayout(LayoutKind.Sequential)] struct ProcessInformation { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
    [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left, Top, Right, Bottom; }
    delegate bool EnumProc(IntPtr window, IntPtr data);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr mode, int flags, uint access, IntPtr attributes);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr OpenDesktop(string name, int flags, bool inherit, uint access);
    [DllImport("user32.dll", SetLastError = true)] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", SetLastError = true)] static extern bool EnumDesktopWindows(IntPtr desktop, EnumProc callback, IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc callback, IntPtr data);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out Rect rect);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder text, int size);
    [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr window, IntPtr dc, uint flags);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr window, int command);
    [DllImport("user32.dll")] static extern IntPtr GetThreadDesktop(uint thread);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder info, int length, out int needed);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CreateProcess(string application, StringBuilder command, IntPtr processAttributes, IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string directory, ref StartupInfo startup, out ProcessInformation information);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out int value, int size);

    static readonly string Out = Environment.GetEnvironmentVariable("D7_OUT") ?? Path.GetTempPath();

    static void Log(string file, string line)
    {
        File.AppendAllText(Path.Combine(Out, file), line + Environment.NewLine);
    }

    static string Quote(string argument)
    {
        if (argument.Length > 0 && argument.IndexOfAny(new[] { ' ', '\t', '"' }) < 0) return argument;
        return "\"" + argument.Replace("\\\"", "\\\\\"").Replace("\"", "\\\"") + "\"";
    }

    static string Describe(IntPtr window)
    {
        uint pid; GetWindowThreadProcessId(window, out pid);
        Rect rect; GetWindowRect(window, out rect);
        int cloaked; DwmGetWindowAttribute(window, 14, out cloaked, 4);
        var title = new StringBuilder(256); GetWindowText(window, title, 256);
        var name = new StringBuilder(256); GetClassName(window, name, 256);
        return String.Format("{{\"hwnd\":{0},\"pid\":{1},\"class\":\"{2}\",\"title\":\"{3}\",\"visible\":{4},\"iconic\":{5},\"cloaked\":{6},\"bounds\":[{7},{8},{9},{10}]}}",
            window.ToInt64(), pid, name, title.ToString().Replace("\\", "\\\\").Replace("\"", "'"), IsWindowVisible(window) ? "true" : "false", IsIconic(window) ? "true" : "false", cloaked,
            rect.Left, rect.Top, rect.Right - rect.Left, rect.Bottom - rect.Top);
    }

    static HashSet<uint> Tree(int root)
    {
        var parents = new Dictionary<uint, uint>();
        using (var search = new System.Management.ManagementObjectSearcher("SELECT ProcessId, ParentProcessId FROM Win32_Process"))
            foreach (System.Management.ManagementObject row in search.Get())
                parents[(uint)row["ProcessId"]] = (uint)row["ParentProcessId"];
        var members = new HashSet<uint> { (uint)root };
        for (bool grown = true; grown; )
        {
            grown = false;
            foreach (var pair in parents)
                if (!members.Contains(pair.Key) && members.Contains(pair.Value)) { members.Add(pair.Key); grown = true; }
        }
        return members;
    }

    static List<IntPtr> TopLevel(HashSet<uint> pids)
    {
        var found = new List<IntPtr>();
        EnumWindows((window, data) =>
        {
            uint pid; GetWindowThreadProcessId(window, out pid);
            if (pids.Contains(pid) && IsWindowVisible(window))
            {
                var name = new StringBuilder(256); GetClassName(window, name, 256);
                if (name.ToString() == "Chrome_WidgetWin_1") found.Add(window);
            }
            return true;
        }, IntPtr.Zero);
        return found;
    }

    static void Capture(IntPtr window, string file)
    {
        Rect rect; GetWindowRect(window, out rect);
        int width = Math.Max(1, rect.Right - rect.Left), height = Math.Max(1, rect.Bottom - rect.Top);
        using (var bitmap = new Bitmap(width, height))
        {
            bool printed;
            using (var graphics = Graphics.FromImage(bitmap))
            {
                IntPtr dc = graphics.GetHdc();
                printed = PrintWindow(window, dc, 2);
                graphics.ReleaseHdc(dc);
            }
            bitmap.Save(Path.Combine(Out, file), ImageFormat.Png);
            Log("o6-desktop.jsonl", String.Format("{{\"printWindow\":{0},\"file\":\"{1}\"}}", printed ? "true" : "false", file));
        }
    }

    static int Desktop(string[] args)
    {
        string name = args[1];
        IntPtr desktop = CreateDesktop(name, IntPtr.Zero, IntPtr.Zero, 0, 0x10000000, IntPtr.Zero);
        if (desktop == IntPtr.Zero) { Log("o6-desktop.jsonl", "{\"createDesktop\":" + Marshal.GetLastWin32Error() + "}"); return 3; }
        var own = new StringBuilder(256); int needed;
        GetUserObjectInformation(GetThreadDesktop(GetCurrentThreadId()), 2, own, 512, out needed);
        var command = new StringBuilder(String.Join(" ", args.Skip(2).Select(Quote)));
        var startup = new StartupInfo { cb = Marshal.SizeOf(typeof(StartupInfo)), lpDesktop = "WinSta0\\" + name };
        ProcessInformation information;
        if (!CreateProcess(null, command, IntPtr.Zero, IntPtr.Zero, false, 0, IntPtr.Zero, null, ref startup, out information))
        {
            Log("o6-desktop.jsonl", "{\"createProcess\":" + Marshal.GetLastWin32Error() + "}");
            return 4;
        }
        Log("o6-desktop.jsonl", String.Format("{{\"desktop\":\"WinSta0\\\\{0}\",\"launcherDesktop\":\"{1}\",\"chromePid\":{2}}}", name, own, information.dwProcessId));
        int seconds = Int32.Parse(Environment.GetEnvironmentVariable("D7_SNAPSHOT_AFTER") ?? "12");
        if (WaitForSingleObject(information.hProcess, (uint)seconds * 1000) == 0) return 0;
        var onHidden = new List<IntPtr>();
        EnumDesktopWindows(desktop, (window, data) => { onHidden.Add(window); return true; }, IntPtr.Zero);
        var visible = onHidden.Where(IsWindowVisible).ToList();
        Log("o6-desktop.jsonl", "{\"onProbeDesktop\":[" + String.Join(",", visible.Select(Describe)) + "],\"allOnProbeDesktop\":" + onHidden.Count + "}");
        var tree = Tree(information.dwProcessId);
        Log("o6-desktop.jsonl", "{\"chromeTopLevelOnLauncherDesktop\":" + TopLevel(tree).Count + "}");
        var main = visible.Where(window => { var n = new StringBuilder(256); GetClassName(window, n, 256); return n.ToString() == "Chrome_WidgetWin_1"; })
            .OrderByDescending(window => { Rect r; GetWindowRect(window, out r); return (r.Right - r.Left) * (r.Bottom - r.Top); }).FirstOrDefault();
        if (main != IntPtr.Zero) Capture(main, "o6-probe-desktop-window.png");
        WaitForSingleObject(information.hProcess, 0xFFFFFFFF);
        return 0;
    }

    static int List(string[] args)
    {
        IntPtr desktop = OpenDesktop(args[1], 0, false, 0x10000000);
        if (desktop == IntPtr.Zero) { Console.WriteLine("{\"openDesktop\":" + Marshal.GetLastWin32Error() + "}"); return 3; }
        var all = new List<IntPtr>();
        EnumDesktopWindows(desktop, (window, data) => { all.Add(window); return true; }, IntPtr.Zero);
        var visible = all.Where(IsWindowVisible).ToList();
        var main = visible.Where(window => { var n = new StringBuilder(256); GetClassName(window, n, 256); return n.ToString() == "Chrome_WidgetWin_1"; })
            .OrderByDescending(window => { Rect r; GetWindowRect(window, out r); return (r.Right - r.Left) * (r.Bottom - r.Top); }).FirstOrDefault();
        string shot = "none";
        if (main != IntPtr.Zero && args.Length > 2)
        {
            Rect rect; GetWindowRect(main, out rect);
            using (var bitmap = new Bitmap(Math.Max(1, rect.Right - rect.Left), Math.Max(1, rect.Bottom - rect.Top)))
            {
                bool printed;
                using (var graphics = Graphics.FromImage(bitmap)) { IntPtr dc = graphics.GetHdc(); printed = PrintWindow(main, dc, 2); graphics.ReleaseHdc(dc); }
                bitmap.Save(args[2], ImageFormat.Png);
                shot = printed ? "printed" : "printWindow failed";
            }
        }
        Console.WriteLine("{\"desktop\":\"" + args[1] + "\",\"windows\":" + all.Count + ",\"visible\":[" + String.Join(",", visible.Select(Describe)) + "],\"shot\":\"" + shot + "\"}");
        CloseDesktop(desktop);
        return 0;
    }

    static int Each(string[] args, string file, Func<IntPtr, string> apply)
    {
        int root = Int32.Parse(args[1]);
        int seconds = Int32.Parse(Environment.GetEnvironmentVariable("D7_AFTER_SECONDS") ?? "120");
        var done = new HashSet<IntPtr>();
        var watch = Stopwatch.StartNew();
        while (watch.Elapsed.TotalSeconds < seconds)
        {
            foreach (var window in TopLevel(Tree(root)))
            {
                if (done.Contains(window)) continue;
                done.Add(window);
                string result = apply(window);
                Log(file, String.Format("{{\"atMs\":{0},\"result\":{1},\"after\":{2}}}", watch.ElapsedMilliseconds, result, Describe(window)));
            }
            Thread.Sleep(done.Count == 0 ? 20 : 250);
        }
        return 0;
    }

    public static int Main(string[] args)
    {
        switch (args.Length == 0 ? "" : args[0])
        {
            case "desktop": return Desktop(args);
            case "list": return List(args);
            case "cloak": return Each(args, "o9-cloak.jsonl", window => { int on = 1; int hr = DwmSetWindowAttribute(window, 13, ref on, 4); return String.Format("{{\"hr\":\"0x{0:X8}\"}}", hr); });
            case "hide": return Each(args, "o10-hide.jsonl", window => String.Format("{{\"wasVisible\":{0}}}", ShowWindow(window, 0) ? "true" : "false"));
            default: Console.Error.WriteLine("usage: d7win desktop <name> <exe> [args] | cloak <pid> | hide <pid>"); return 2;
        }
    }
}
