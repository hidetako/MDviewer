# 署名の道具をそろえる(Azure Artifact Signing)。
#   先に actions/setup-dotnet(10.0.x)と azure/login を済ませておく。
#   終わると、後の手順で使う次の環境変数が入る:
#     SIGNTOOL  … signtool.exe の場所
#     SIGN_DLIB … Microsoft の署名部品(dlib)
#     SIGN_META … 署名先(アカウントと証明書プロファイル)を書いたファイル
#     ISCC_SIGN … Inno Setup(ISCC.exe)に渡す署名コマンド(/S…)。/DSignToolName=artifactsign と一緒に渡す
#   どれも登録の名前や場所で、鍵ではない。署名できるのは、このリポジトリの signing 環境からだけ。
$ErrorActionPreference = 'Stop'
$dir = Join-Path $env:RUNNER_TEMP 'artifact-signing'
New-Item -ItemType Directory -Force $dir | Out-Null

# Microsoft の署名部品(版を固定)
$pkg = Join-Path $dir 'client.zip'
curl.exe -fsSL --retry 3 -o $pkg 'https://api.nuget.org/v3-flatcontainer/microsoft.artifactsigning.client/1.0.151/microsoft.artifactsigning.client.1.0.151.nupkg'
if ($LASTEXITCODE -ne 0) { throw '署名部品を取得できませんでした' }
Expand-Archive -LiteralPath $pkg -DestinationPath (Join-Path $dir 'client') -Force
$dlib = Join-Path $dir 'client\bin\x64\Azure.CodeSigning.Dlib.dll'
if (-not (Test-Path $dlib)) { throw '署名部品(dlib)が見つかりません' }

# 署名先。ログインは azure/login のもの(Azure CLI)だけを使う(ほかの方法を順に試して待たされないように)
$meta = Join-Path $dir 'metadata.json'
@{
  Endpoint = 'https://jpe.codesigning.azure.net/'
  CodeSigningAccountName = 'andohp-signing'
  CertificateProfileName = 'mailapp-public'
  CorrelationId = "$($env:GITHUB_REPOSITORY)-$($env:GITHUB_RUN_ID)"
  ExcludeCredentials = @('EnvironmentCredential', 'WorkloadIdentityCredential', 'ManagedIdentityCredential', 'SharedTokenCacheCredential', 'VisualStudioCredential', 'VisualStudioCodeCredential', 'AzurePowerShellCredential', 'AzureDeveloperCliCredential', 'InteractiveBrowserCredential')
} | ConvertTo-Json | Set-Content -Path $meta -Encoding utf8

$signtool = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\signtool.exe" | Sort-Object FullName | Select-Object -Last 1
if (-not $signtool) { throw 'signtool.exe が見つかりません' }
$tool = $signtool.FullName
Write-Host "signtool: $tool"

# 試しに 1 つ署名して、ログイン・権限・署名先の設定が正しいことを先に確かめる。
# (試す相手は署名部品の写し。もとは Microsoft の署名が入っていて、署名するとこちらの署名に置き換わる。
#  Windows 付属のファイルは、署名し直しても Windows のカタログの署名が先に見えてしまい、確かめにならない)
$probe = Join-Path $dir 'probe.dll'
Copy-Item $dlib $probe
& $tool sign /v /fd SHA256 /tr http://timestamp.acs.microsoft.com /td SHA256 /dlib $dlib /dmdf $meta $probe
if ($LASTEXITCODE -ne 0) { throw '試しの署名に失敗しました(ログイン・権限・署名先の設定を確認)' }
$sig = Get-AuthenticodeSignature $probe
Write-Host "試しの署名: $($sig.Status) / $($sig.SignerCertificate.Subject)"
if ($sig.Status -ne 'Valid') { throw "試しの署名が有効になりません: $($sig.Status) $($sig.StatusMessage)" }
if ($sig.SignerCertificate.Subject -match 'O=Microsoft Corporation') { throw '試しの署名が、こちらの署名に置き換わっていません' }

# Inno Setup 用の署名コマンド($q は引用符、$f は対象のファイル。どちらも Inno Setup が置き換える)
$isccSign = '/Sartifactsign=$q' + $tool + '$q sign /fd SHA256 /tr http://timestamp.acs.microsoft.com /td SHA256 /dlib $q' + $dlib + '$q /dmdf $q' + $meta + '$q $f'

"SIGNTOOL=$tool" >> $env:GITHUB_ENV
"SIGN_DLIB=$dlib" >> $env:GITHUB_ENV
"SIGN_META=$meta" >> $env:GITHUB_ENV
"ISCC_SIGN=$isccSign" >> $env:GITHUB_ENV
