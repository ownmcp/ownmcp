import { run, tracked } from "./harness.ts";
import { long } from "./installed-targets.ts";

const windows = `
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class Setup {
  delegate bool Each(IntPtr window, IntPtr none);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each each, IntPtr none);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, Each each, IntPtr none);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr window);
  [DllImport("user32.dll")] static extern IntPtr GetDlgItem(IntPtr window, int id);
  [DllImport("user32.dll")] static extern int GetWindowLongW(IntPtr window, int index);
  [DllImport("user32.dll")] static extern bool PostMessageW(IntPtr window, uint message, IntPtr first, IntPtr second);
  [DllImport("user32.dll")] static extern IntPtr SendMessageTimeoutW(IntPtr window, uint message, IntPtr first, IntPtr second, uint flags, uint wait, out IntPtr result);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessageTimeoutW(IntPtr window, uint message, IntPtr length, StringBuilder text, uint flags, uint wait, out IntPtr result);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr window, StringBuilder text, int length);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr window, StringBuilder text, int length);
  static bool IsOf(IntPtr window, string name) {
    var text = new StringBuilder(100);
    GetClassNameW(window, text, 100);
    return text.ToString() == name;
  }
  static string Title(IntPtr window) {
    var text = new StringBuilder(200);
    GetWindowTextW(window, text, 200);
    return text.ToString();
  }
  static string Message(IntPtr window) {
    var text = new StringBuilder(1000);
    IntPtr result;
    SendMessageTimeoutW(GetDlgItem(window, 0xFFFF), 0x000D, (IntPtr)1000, text, 2, 1000, out result);
    return text.Replace("\\r", "").Replace("\\n", " ").ToString();
  }
  static List<string> Choices(IntPtr window) {
    var choices = new List<string>();
    EnumChildWindows(window, (child, none) => {
      if (!IsWindowVisible(child) || !IsOf(child, "Button") || (GetWindowLongW(child, -16) & 0xF) != 9) return true;
      IntPtr on;
      SendMessageTimeoutW(child, 0x00F0, IntPtr.Zero, IntPtr.Zero, 2, 1000, out on);
      choices.Add(on == (IntPtr)1 ? "chosen" : IsWindowEnabled(child) ? "open" : "closed");
      return true;
    }, IntPtr.Zero);
    return choices;
  }
  public static string[] Look() {
    var seen = new List<string>();
    EnumWindows((window, none) => {
      if (!IsWindowVisible(window) || !IsWindowEnabled(window) || !IsOf(window, "#32770") || !Title(window).StartsWith("OwnMCP")) return true;
      if (GetDlgItem(window, 1028) == IntPtr.Zero) {
        seen.Add(Message(window));
        PostMessageW(window, 0x0010, IntPtr.Zero, IntPtr.Zero);
        return true;
      }
      seen.Add((Title(window) + " " + string.Join(" ", Choices(window))).Trim());
      var next = GetDlgItem(window, 1);
      if (IsWindowEnabled(next)) PostMessageW(next, 0x00F5, IntPtr.Zero, IntPtr.Zero);
      return true;
    }, IntPtr.Zero);
    return seen.ToArray();
  }
}
'@
`;

export const withPages = async (setup: string, work: (setup: Bun.Subprocess) => Promise<unknown> = (started) => started.exited) => {
  const started = Bun.spawn([setup], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  tracked(started.pid);
  const look = `${windows}$seen = @{}; while (Get-Process -Id ${started.pid} -ErrorAction SilentlyContinue) { foreach ($page in [Setup]::Look()) { if (-not $seen[$page]) { $seen[$page] = $true; $page } }; Start-Sleep -Milliseconds 300 }`;
  const looking = run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", look], { timeoutMs: long });
  await work(started);
  const looked = await looking;
  return { exitCode: await started.exited, pages: looked.stdout.split(/\r?\n/).filter((line) => line !== ""), stderr: looked.stderr };
};
