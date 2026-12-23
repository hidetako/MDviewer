# MD Viewer が出したダイアログのボタンを押し、その文面を返す (windows-smoke.mjs から呼ぶ)
#   -Button : 1=OK/保存  2=キャンセル  6=はい  7=いいえ
param([int]$ProcessId, [int]$Button, [int]$TimeoutSec = 20)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class Dlg {
  delegate bool Proc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(Proc p, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr w, Proc p, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr h, uint m, IntPtr w, StringBuilder l);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern IntPtr GetDlgItem(IntPtr h, int id);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  static string Class(IntPtr h) { var s = new StringBuilder(64); GetClassName(h, s, 64); return s.ToString(); }
  static string TextOf(IntPtr h) { var s = new StringBuilder(2000); SendMessage(h, 0x000D, (IntPtr)2000, s); return s.ToString(); }
  public static IntPtr Find(int pid, int button) {
    var found = IntPtr.Zero;
    EnumWindows((h, l) => {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p != pid || !IsWindowVisible(h) || Class(h) != "#32770" || GetDlgItem(h, button) == IntPtr.Zero) return true;
      found = h; return false;
    }, IntPtr.Zero);
    return found;
  }
  public static string Message(IntPtr dialog) {
    var t = new List<string>();
    EnumChildWindows(dialog, (h, l) => { if (Class(h) == "Static") t.Add(TextOf(h)); return true; }, IntPtr.Zero);
    return string.Join(" ", t.ToArray());
  }
  public static void Press(IntPtr dialog, int button) { PostMessage(dialog, 0x0111, (IntPtr)button, GetDlgItem(dialog, button)); }
}
'@
$limit = (Get-Date).AddSeconds($TimeoutSec)
while ((Get-Date) -lt $limit) {
  $d = [Dlg]::Find($ProcessId, $Button)
  if ($d -ne [IntPtr]::Zero) {
    Start-Sleep -Milliseconds 700   # ファイルのダイアログは、出てから操作を受け付けるまでに間がある
    [Dlg]::Message($d)
    [Dlg]::Press($d, $Button)
    exit 0
  }
  Start-Sleep -Milliseconds 200
}
Write-Error "ダイアログが出ませんでした"
