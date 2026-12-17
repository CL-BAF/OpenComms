# Prepare the matching Microsoft Edge WebDriver for the Windows x64 release
# runner. Never install or launch it here. The caller supplies a fresh folder.
[CmdletBinding()]
param([Parameter(Mandatory)][string]$OutputDirectory)

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT' -or [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne 'X64' -or
    -not [Environment]::Is64BitProcess) {
  throw 'Use Windows x64 with a 64-bit PowerShell session.'
}

$client = 'Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
$version = $null
foreach ($base in @('HKLM:\SOFTWARE\WOW6432Node', 'HKCU:\Software')) {
  $key = Join-Path $base $client
  if (Test-Path -LiteralPath $key) {
    $value = (Get-ItemProperty -LiteralPath $key -Name pv -ErrorAction SilentlyContinue).pv
    if ($value -match '^\d{1,6}(\.\d{1,6}){3}$' -and [Version]$value -gt [Version]'0.0.0.0') {
      $version = $value
      break
    }
  }
}
if (-not $version) { throw 'No registered WebView2 runtime version. Install WebView2 on the disposable runner.' }
if (-not [IO.Path]::IsPathRooted($OutputDirectory) -or (Test-Path -LiteralPath $OutputDirectory)) {
  throw 'Choose a new, absolute WebDriver output directory.'
}
$directory = (New-Item -ItemType Directory -Path $OutputDirectory).FullName
$archive = Join-Path $directory 'driver.zip'
$driver = Join-Path $directory 'msedgedriver.exe'
$uri = "https://msedgedriver.microsoft.com/$version/edgedriver_win64.zip"
Invoke-WebRequest -UseBasicParsing -Uri $uri -OutFile $archive -TimeoutSec 90
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::OpenRead($archive)
try {
  $entries = @($zip.Entries | Where-Object { $_.FullName -ceq 'msedgedriver.exe' })
  if ($entries.Count -ne 1 -or $entries[0].Length -le 0 -or $entries[0].Length -gt 128MB) {
    throw 'Unexpected contents in the Edge WebDriver archive.'
  }
  [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entries[0], $driver, $false)
} finally {
  $zip.Dispose()
}
$signature = Get-AuthenticodeSignature -LiteralPath $driver
if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(^|,\s*)CN=Microsoft Corporation(,|$)') {
  throw 'Edge WebDriver did not pass Microsoft signature verification. Do not launch it.'
}
if ((Get-Item -LiteralPath $driver).VersionInfo.ProductVersion -ne $version) {
  throw 'Edge WebDriver does not match the installed WebView2 runtime.'
}
Write-Host "Matched signed Microsoft Edge WebDriver to WebView2 $version."
Write-Output $driver
