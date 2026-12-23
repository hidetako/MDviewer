# MD Viewer が出したダイアログのボタンを押す (windows-smoke.mjs から呼ぶ)
#   -Button : 1=OK/保存  2=キャンセル  6=はい  7=いいえ
param([int]$ProcessId, [int]$Button, [int]$TimeoutSec = 20)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$A = [System.Windows.Automation.AutomationElement]
$scope = [System.Windows.Automation.TreeScope]
function Cond($p, $v) { New-Object System.Windows.Automation.PropertyCondition($p, $v) }
$limit = (Get-Date).AddSeconds($TimeoutSec)
while ((Get-Date) -lt $limit) {
  foreach ($w in $A::RootElement.FindAll($scope::Children, (Cond $A::ProcessIdProperty $ProcessId))) {
    $dialogs = @($w | Where-Object { $_.Current.ClassName -eq '#32770' }) + @($w.FindAll($scope::Children, (Cond $A::ClassNameProperty '#32770')))
    foreach ($d in $dialogs) {
      $b = $d.FindAll($scope::Descendants, (Cond $A::AutomationIdProperty "$Button")) |
        Where-Object { $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button } | Select-Object -First 1
      if ($b) {
        $texts = $d.FindAll($scope::Children, (Cond $A::ControlTypeProperty ([System.Windows.Automation.ControlType]::Text))) | ForEach-Object { $_.Current.Name }
        $b.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
        [Console]::OutputEncoding = [Text.Encoding]::UTF8
        "$($d.Current.Name): $($texts -join ' ')"
        exit 0
      }
    }
  }
  Start-Sleep -Milliseconds 200
}
Write-Error "ダイアログが出ませんでした"
exit 1
