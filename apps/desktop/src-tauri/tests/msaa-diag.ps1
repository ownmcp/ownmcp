param([int]$Process)
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class Probe {
  [DllImport("oleacc.dll")] public static extern int AccessibleObjectFromWindow(IntPtr hwnd, uint id, ref Guid iid, [MarshalAs(UnmanagedType.IDispatch)] out object acc);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct TITLEBARINFO { public int cbSize; public RECT rcTitleBar; [MarshalAs(UnmanagedType.ByValArray, SizeConst = 6)] public int[] rgstate; }
  [DllImport("user32.dll")] public static extern bool GetTitleBarInfo(IntPtr hwnd, ref TITLEBARINFO info);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hwnd, int index);
  [DllImport("kernel32.dll")] public static extern uint WTSGetActiveConsoleSessionId();
  [DllImport("kernel32.dll")] public static extern bool ProcessIdToSessionId(uint pid, out uint session);
  public static TITLEBARINFO Title(IntPtr hwnd) { var info = new TITLEBARINFO(); info.cbSize = Marshal.SizeOf(info); GetTitleBarInfo(hwnd, ref info); return info; }
}
"@
$p = Get-Process -Id $Process
$hwnd = $p.MainWindowHandle
"hwnd $hwnd title '$($p.MainWindowTitle)' style 0x{0:x}" -f ([Probe]::GetWindowLong($hwnd, -16))
$s = 0; [Probe]::ProcessIdToSessionId([uint32]$Process, [ref]$s) | Out-Null
"session $s console $([Probe]::WTSGetActiveConsoleSessionId()) user $env:USERNAME interactive $([Environment]::UserInteractive)"
$t = [Probe]::Title($hwnd)
"titlebar rect $($t.rcTitleBar.Left),$($t.rcTitleBar.Top),$($t.rcTitleBar.Right),$($t.rcTitleBar.Bottom) states $($t.rgstate -join ',')"
$iid = [Guid]'618736e0-3c3d-11cf-810c-00aa00389b71'
foreach ($pair in @(@('WINDOW', 0), @('TITLEBAR', 0xFFFFFFFE), @('CLIENT', 0xFFFFFFFC))) {
  $acc = $null
  $hr = [Probe]::AccessibleObjectFromWindow($hwnd, [uint32]$pair[1], [ref]$iid, [ref]$acc)
  if ($hr -ne 0 -or -not $acc) { "$($pair[0]) hr 0x{0:x}" -f $hr; continue }
  "$($pair[0]) name '$($acc.accName(0))' role $($acc.accRole(0)) children $($acc.accChildCount)"
  for ($i = 1; $i -le $acc.accChildCount; $i++) { try { "  child $i '$($acc.accName($i))' role $($acc.accRole($i)) state 0x{0:x} action '$($acc.accDefaultAction($i))'" -f $acc.accState($i) } catch { "  child $i failed $($_.Exception.Message)" } }
}
