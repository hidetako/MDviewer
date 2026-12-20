# 渡されたファイルに発行元の署名を付け、付いたことを確かめる。
#   署名の道具(signing-setup.ps1 が入れる SIGNTOOL など)が無いとき — 手元でのビルドや、
#   外部からの Pull Request — は何もしない(署名なしで組み立てが続く)。
#   -VerifyOnly を付けると、署名はせずに「有効な署名と時刻の証明が付いているか」だけを確かめる。
param(
  [switch]$VerifyOnly,
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$Files
)
$ErrorActionPreference = 'Stop'
if (-not $env:SIGNTOOL) { Write-Host '署名の道具が無いので、署名は省きます'; exit 0 }
$targets = @($Files | ForEach-Object { Get-Item $_ } | ForEach-Object { $_.FullName })
if (-not $targets) { throw '署名するファイルがありません' }
if (-not $VerifyOnly) {
  & $env:SIGNTOOL sign /fd SHA256 /tr http://timestamp.acs.microsoft.com /td SHA256 /dlib $env:SIGN_DLIB /dmdf $env:SIGN_META @targets
  if ($LASTEXITCODE -ne 0) { throw '署名に失敗しました' }
}
foreach ($f in $targets) {
  $s = Get-AuthenticodeSignature $f
  Write-Host "$(Split-Path $f -Leaf): $($s.Status) / $($s.SignerCertificate.Subject) / 時刻証明: $([bool]$s.TimeStamperCertificate)"
  if ($s.Status -ne 'Valid' -or -not $s.TimeStamperCertificate) { throw "$(Split-Path $f -Leaf) の署名が正しくありません: $($s.Status) $($s.StatusMessage)" }
}
