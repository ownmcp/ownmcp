import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run, tracked, until } from "./harness.ts";
import { long } from "./installed-targets.ts";

const windows = `$ErrorActionPreference = 'Stop'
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
  [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr window);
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
  static string Text(IntPtr control) {
    var text = new StringBuilder(1000);
    IntPtr result;
    SendMessageTimeoutW(control, 0x000D, (IntPtr)1000, text, 2, 1000, out result);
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
  static void Choose(IntPtr window, int button) {
    PostMessageW(window, 0x0111, (IntPtr)button, GetDlgItem(window, button));
  }
  static string Reason(IntPtr window) {
    var reason = "";
    if (IsWindowEnabled(GetDlgItem(window, 1)) || !IsWindowEnabled(GetDlgItem(window, 2))) return reason;
    EnumChildWindows(window, (child, none) => {
      if (GetDlgCtrlID(child) == 1006 && IsWindowVisible(child)) reason = Text(child);
      return true;
    }, IntPtr.Zero);
    return reason;
  }
  public static string Shown() {
    var shown = new List<string>();
    EnumWindows((window, none) => {
      if (!IsWindowVisible(window) || !IsOf(window, "#32770") || !Title(window).StartsWith("OwnMCP")) return true;
      shown.Add(Title(window) + (IsWindowEnabled(window) ? "" : " (closed)"));
      EnumChildWindows(window, (child, alsoNone) => {
        if (IsWindowVisible(child)) shown.Add(Text(child) + (IsWindowEnabled(child) ? "" : " (closed)"));
        return true;
      }, IntPtr.Zero);
      return true;
    }, IntPtr.Zero);
    return shown.Count == 0 ? "no window" : string.Join(" / ", shown);
  }
  public static string[] Look() {
    var seen = new List<string>();
    EnumWindows((window, none) => {
      if (!IsWindowVisible(window) || !IsWindowEnabled(window) || !IsOf(window, "#32770") || !Title(window).StartsWith("OwnMCP")) return true;
      if (GetDlgItem(window, 1028) == IntPtr.Zero) {
        seen.Add(Text(GetDlgItem(window, 0xFFFF)));
        if (GetDlgItem(window, 1) == IntPtr.Zero) PostMessageW(window, 0x0010, IntPtr.Zero, IntPtr.Zero);
        else Choose(window, 1);
        return true;
      }
      var reason = Reason(window);
      if (reason != "") {
        seen.Add(reason);
        Choose(window, 2);
        return true;
      }
      seen.Add((Title(window) + " " + string.Join(" ", Choices(window))).Trim());
      if (IsWindowEnabled(GetDlgItem(window, 1))) Choose(window, 1);
      return true;
    }, IntPtr.Zero);
    return seen.ToArray();
  }
}
'@
`;

const longestOnePage = 120;

type Stand = { readonly page: string; readonly marker: string };

export const withPages = async (command: readonly string[], work: (setup: Bun.Subprocess) => Promise<unknown> = (started) => started.exited, stand?: Stand) => {
  const started = Bun.spawn([...command], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  tracked(started.pid);
  const look = `${windows}$seen = @{}; $shown = ''; $since = Get-Date
while (Get-Process -Id ${started.pid} -ErrorAction SilentlyContinue) {
${stand === undefined ? "" : `  if ((Test-Path -LiteralPath '${stand.marker}') -and [Setup]::Shown().Contains('${stand.page}')) { if (-not $stood) { $stood = $true; Set-Content -LiteralPath '${stand.marker}' 'stands' }; $since = Get-Date; Start-Sleep -Milliseconds 300; continue }
`}  foreach ($page in [Setup]::Look()) { if (-not $seen[$page]) { $seen[$page] = $true; $page } }
  $now = [Setup]::Shown()
  if ($now -ne $shown) { $shown = $now; $since = Get-Date }
  if (((Get-Date) - $since).TotalSeconds -gt ${longestOnePage}) {
    [Console]::Error.WriteLine("The setup stayed ${longestOnePage} s on: $shown")
    exit 3
  }
  Start-Sleep -Milliseconds 300
}`;
  const looking = run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", look], { timeoutMs: long }).then((looked) => {
    if (looked.exitCode !== 0) started.kill();
    return looked;
  });
  await work(started);
  const looked = await looking;
  if (looked.exitCode !== 0) throw new Error(`The pages of the setup have no end: exit ${looked.exitCode}, pages ${JSON.stringify(looked.stdout)}, ${looked.stderr}`);
  return { exitCode: await started.exited, pages: looked.stdout.split(/\r?\n/).filter((line) => line !== ""), stderr: looked.stderr };
};

export const standingOn = async (page: string, command: readonly string[]) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "ownmcp-stand-"));
  const marker = path.join(folder, "marker");
  fs.writeFileSync(marker, "");
  const spawned = Promise.withResolvers<Bun.Subprocess>();
  const shown = withPages(
    command,
    (started) => {
      spawned.resolve(started);
      return started.exited;
    },
    { page, marker },
  );
  const setup = await spawned.promise;
  await until(async () => fs.readFileSync(marker, "utf8").startsWith("stands"), 120_000, `The page "${page}"`);
  const goOn = () => {
    fs.rmSync(folder, { recursive: true, maxRetries: 10, retryDelay: 100 });
    return shown;
  };
  return {
    goOn,
    end: () => {
      setup.kill();
      return goOn();
    },
  };
};
