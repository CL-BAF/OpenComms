import { spawn } from "node:child_process"
import { lstatSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { gzipSync } from "node:zlib"
import { iconIcoBytes } from "./icon-base64.js"

type WizardMode = "install" | "uninstall" | "prompt"

export const WIZARD_RECEIPT = "opencomms-wizard.json"

/**
 * The wizard is too long for a UTF-16 -EncodedCommand argument on Windows.
 * Compress only our embedded source. No path, input or log value becomes code.
 * The optional icon travels over stdin so no fixed temporary file is needed.
 */
export function wizardCommand(mode: WizardMode): string {
  const body = gzipSync(Buffer.from(WIZARD_PS1, "utf8")).toString("base64")
  const flags =
    mode === "install"
      ? "-IconBytes ([Convert]::FromBase64String([Console]::In.ReadToEnd()))"
      : "-Uninstall -ParentId ([int]$env:OPENCOMMS_WIZARD_PARENT)" + (mode === "prompt" ? " -Prompt" : "")
  return [
    "$ErrorActionPreference='Stop'",
    "$compressed=[IO.MemoryStream]::new([Convert]::FromBase64String('" + body + "'))",
    "$stream=[IO.Compression.GZipStream]::new($compressed,[IO.Compression.CompressionMode]::Decompress)",
    "$reader=[IO.StreamReader]::new($stream,[Text.Encoding]::UTF8)",
    "try { $wizard=[ScriptBlock]::Create($reader.ReadToEnd()) } finally { $reader.Dispose() }",
    "& $wizard " + flags,
  ].join("; ")
}

export function launchWindowsWizard(
  mode: "install" | "uninstall",
  args: string[],
  logFile: string,
): { code: number; output: string } {
  const root = process.env["SystemRoot"]
  if (!root) return { code: 1, output: "Windows system directory is unavailable." }
  const dir = dirname(process.execPath)
  try {
    if (mode === "uninstall") {
      if (args.length !== 1 || !["--confirm", "--prompt"].includes(args[0] ?? ""))
        return { code: 1, output: "Run opencomms uninstall-self --confirm to remove the wizard's tracked files." }
      const receipt = lstatSync(join(dir, WIZARD_RECEIPT), { throwIfNoEntry: false })
      if (
        basename(process.execPath).toLowerCase() !== "opencomms.exe" ||
        !receipt?.isFile() ||
        receipt.isSymbolicLink()
      )
        return {
          code: 1,
          output:
            "No wizard receipt for this executable. Use the original installer to uninstall, or remove only the portable executable manually.",
        }
    }
    const command = wizardCommand(mode === "uninstall" && args[0] === "--prompt" ? "prompt" : mode)
    if (command.length > 30_000) throw new Error("Embedded setup script exceeds the Windows command line limit.")
    const child = spawn(
      join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-STA", "-Command", command],
      {
        detached: true,
        stdio: [mode === "install" ? "pipe" : "ignore", "ignore", "ignore"],
        windowsHide: true,
        env: {
          ...process.env,
          OPENCOMMS_WIZARD_EXE: process.execPath,
          OPENCOMMS_WIZARD_DIR: dir,
          OPENCOMMS_WIZARD_LOG: logFile,
          OPENCOMMS_WIZARD_PARENT: String(process.pid),
        },
      },
    )
    const failed = (error: Error) => {
      process.stderr.write(`Windows setup could not start: ${error.message}\n`)
      process.exitCode = 1
    }
    child.on("error", failed)
    child.stdin?.on("error", failed)
    if (mode === "install") child.stdin?.end(Buffer.from(iconIcoBytes()).toString("base64"))
    child.unref()
  } catch (error) {
    return { code: 1, output: `Windows setup could not start: ${(error as Error).message}` }
  }
  return {
    code: 0,
    output:
      mode === "install"
        ? "Windows setup requested. Follow the wizard to finish."
        : `Uninstall requested. The wizard will verify file ownership after this process exits. Check ${logFile} for the outcome.`,
  }
}

export const WIZARD_PS1 = String.raw`param(
  # Path data is passed separately from the embedded script.
  [string]$SourceExe = $env:OPENCOMMS_WIZARD_EXE,
  [byte[]]$IconBytes,
  [string]$InstallDir = $env:OPENCOMMS_WIZARD_DIR,
  [int]$ParentId = 0,
  [switch]$Prompt,
  [switch]$TestCore,
  [switch]$Uninstall
)
$ErrorActionPreference = "Stop"
$script:logPath = if ($env:OPENCOMMS_WIZARD_LOG) { $env:OPENCOMMS_WIZARD_LOG } else { Join-Path $env:LOCALAPPDATA "OpenComms\logs\installer.log" }

function Write-InstallLog([string]$message) {
  try {
    $null = Get-SafePath $script:logPath
    $parent = Split-Path -Parent $script:logPath
    [IO.Directory]::CreateDirectory($parent) | Out-Null
    Add-Content -LiteralPath $script:logPath -Value ("[" + (Get-Date).ToString("o") + "] " + $message)
  } catch { }
}

trap {
  $detail = $_.Exception.ToString()
  Write-InstallLog ("FATAL: " + $detail)
  if ($TestCore -or ($Uninstall -and -not $Prompt)) { [Console]::Error.WriteLine($detail); exit 1 }
  try {
    Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue
    [System.Windows.Forms.MessageBox]::Show("OpenComms setup could not start or complete." + [Environment]::NewLine + [Environment]::NewLine + $detail + [Environment]::NewLine + [Environment]::NewLine + "Log: " + $script:logPath, "OpenComms Setup", "OK", "Error") | Out-Null
  } catch { }
  exit 1
}

function Get-DefaultInstallDir {
  Join-Path $env:LOCALAPPDATA "Programs\OpenComms"
}

function Get-StartMenuDir {
  Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\OpenComms"
}

function Get-DesktopDir {
  [Environment]::GetFolderPath("Desktop")
}

function Get-UserPathRaw {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $false)
  try { return [string]$key.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) }
  finally { $key.Close() }
}

function Set-UserPath([string]$newValue) {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $true)
  try {
    $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
    try { $kind = $key.GetValueKind("Path") } catch { $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString }
    $key.SetValue("Path", $newValue, $kind)
  } finally { $key.Close() }
  Add-Type -Namespace OpenCommsNative -Name Win32 -MemberDefinition '[DllImport("user32.dll", SetLastError = true)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);' -ErrorAction SilentlyContinue
  $result = [UIntPtr]::Zero
  [OpenCommsNative.Win32]::SendMessageTimeout([IntPtr]0xffff, 0x1A, [UIntPtr]::Zero, "Environment", 2, 5000, [ref]$result) | Out-Null
}

function Add-ToUserPath([string]$dir, $ownership) {
  $current = Get-UserPathRaw
  foreach ($part in ($current -split ";")) {
    if ($part.Trim().TrimEnd("\") -eq $dir) { return $false }
  }
  $ownership.pathBefore = $current
  if ($current -ne "") { $current += ";" }
  $ownership.pathAfter = $current + $dir
  Set-UserPath $ownership.pathAfter
  return $true
}

function Remove-FromUserPath([string]$dir) {
  $current = Get-UserPathRaw
  $parts = [Collections.Generic.List[string]]::new()
  $parts.AddRange([string[]]($current -split ";"))
  $index = $parts.LastIndexOf($dir)
  if ($index -lt 0) { return }
  $parts.RemoveAt($index)
  Set-UserPath ($parts -join ";")
}

function New-Shortcut([string]$linkPath, [string]$targetPath, [string]$arguments, [string]$description, [string]$iconPath, [string]$workingDir) {
  $shell = New-Object -ComObject WScript.Shell
  $link = $shell.CreateShortcut($linkPath)
  $link.TargetPath = $targetPath
  if ($arguments -ne "") { $link.Arguments = $arguments }
  $link.Description = $description
  $link.WorkingDirectory = if ($workingDir -ne "") { $workingDir } else { Split-Path -Parent $targetPath }
  if ($iconPath -ne "") { $link.IconLocation = "$iconPath, 0" }
  $link.Save()
}

# Refuse path aliases, reparse points (including junctions) and volume roots.
# A receipt contains only hashes for these fixed names. It never supplies paths.
function Get-SafePath([string]$value) {
  if ($value -notmatch '^[A-Za-z]:\\' -or $value.Substring(2) -match '[:;%"\x00-\x1f]' -or $value -match '\\\.\.?(\\|$)') {
    throw "Choose an absolute local path without path aliases or environment variables."
  }
  $full = [IO.Path]::GetFullPath($value).TrimEnd("\")
  if ($full.Length -le 2 -or $full -ne $value.TrimEnd("\")) { throw "Choose a canonical location below the drive root." }
  $cursor = $full
  while ($cursor -and $cursor.Length -gt 3) {
    try {
      $attributes = [IO.File]::GetAttributes($cursor)
      if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw "Refusing a linked location: $cursor" }
    } catch [IO.FileNotFoundException] { } catch [IO.DirectoryNotFoundException] { }
    $cursor = [IO.Path]::GetDirectoryName($cursor)
  }
  return $full
}

function Get-FileDigest([string]$file) {
  $file = Get-SafePath $file
  if ([IO.Directory]::Exists($file)) { throw "A directory occupies a setup file path: $file" }
  if (-not [IO.File]::Exists($file)) { return "" }
  return (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash
}

function Get-Ownership([string]$dir, [bool]$menu, [bool]$desktop, [bool]$removing) {
  $manifest = Join-Path $dir "opencomms-wizard.json"
  $files = [ordered]@{
    exe = Join-Path $dir "opencomms.exe"
    icon = Join-Path $dir "icon.ico"
    launcher = Join-Path $dir "OpenComms.vbs"
  }
  $record = @{ schema = 1; folder = $dir; addedPath = $false; hashes = @{} }
  $digest = Get-FileDigest $manifest
  if ($digest) {
    if ((Get-Item -LiteralPath $manifest -Force).Length -gt 8192) { throw "Invalid setup receipt: $manifest" }
    $prior = [IO.File]::ReadAllText($manifest) | ConvertFrom-Json
    if ($prior.schema -ne 1 -or $prior.folder -ne $dir -or $prior.addedPath -isnot [bool] -or -not $prior.hashes.exe) {
      throw "Invalid setup receipt for $dir. Use the original installer."
    }
    foreach ($entry in $prior.hashes.PSObject.Properties) {
      if ($entry.Name -notin @("exe","icon","launcher","menu","uninstall","desktop") -or
          $entry.Value -isnot [string] -or $entry.Value -notmatch '^[0-9a-f]{64}$') {
        throw "Invalid file ownership in $manifest"
      }
      $record.hashes[$entry.Name] = $entry.Value
    }
    $record.addedPath = $prior.addedPath
  } elseif ($removing) { throw "Missing wizard receipt. Use the original installer." }
  if ($TestCore -and ($record.addedPath -or $record.hashes.menu -or $record.hashes.uninstall -or $record.hashes.desktop)) {
    throw "Fixture mode cannot change user integration."
  }
  if ($menu -or $record.hashes.menu -or $record.hashes.uninstall) {
    $files.menu = Join-Path (Get-StartMenuDir) "OpenComms.lnk"
    $files.uninstall = Join-Path (Get-StartMenuDir) "OpenComms Uninstall.lnk"
  }
  if ($desktop -or $record.hashes.desktop) { $files.desktop = Join-Path (Get-DesktopDir) "OpenComms.lnk" }
  $original = @{}
  foreach ($key in $files.Keys) {
    $existing = Get-FileDigest $files[$key]
    if ($existing -and $existing -ne $record.hashes[$key]) {
      throw "Untracked or modified file, leaving it untouched: $($files[$key]). Use a different location or inspect the file first."
    }
    $original[$key] = $existing
  }
  return @{
    files = $files; record = $record; manifest = $manifest; digest = $digest
    original = $original; changes = [Collections.Generic.List[object]]::new()
  }
}

# Keep replacement backups on each destination volume until the final receipt commits.
function Set-CheckedFile($ownership, [string]$destination, [string]$expected, [scriptblock]$writer) {
  $parent = [IO.Path]::GetDirectoryName((Get-SafePath $destination))
  [IO.Directory]::CreateDirectory($parent) | Out-Null
  $stage = Join-Path $parent (([guid]::NewGuid()).ToString("N") + [IO.Path]::GetExtension($destination))
  try {
    & $writer $stage
    $next = Get-FileDigest $stage
    if (-not $next) { throw "Setup did not create $destination" }
    $actual = Get-FileDigest $destination
    if ($expected -ne $actual) { throw "File ownership changed: $destination" }
    if ($next -eq $actual) { return $next }
    $entry = @{ file = $destination; before = $actual; after = $next; backup = "$stage.bak" }
    if ($actual) {
      [IO.File]::Replace($stage, $destination, $entry.backup)
    } else {
      [IO.File]::Move($stage, $destination)
    }
    $ownership.changes.Add($entry)
    return $next
  } finally {
    if ([IO.File]::Exists($stage)) { [IO.File]::Delete($stage) }
  }
}

function Undo-InstallChanges($ownership) {
  $failed = [Collections.Generic.List[string]]::new()
  if ($ownership.pathAfter) {
    try {
      $current = Get-UserPathRaw
      if ($current -ceq $ownership.pathAfter) { Set-UserPath $ownership.pathBefore }
      elseif ($current -cne $ownership.pathBefore) { $failed.Add("user PATH changed") }
    } catch { $failed.Add("user PATH") }
  }
  for ($i = $ownership.changes.Count - 1; $i -ge 0; $i--) {
    $entry = $ownership.changes[$i]
    try {
      if ((Get-FileDigest $entry.file) -ne $entry.after) { throw "Installed file changed." }
      if ($entry.before) {
        if ((Get-FileDigest $entry.backup) -ne $entry.before) { throw "Backup changed." }
        [IO.File]::Replace($entry.backup, $entry.file, [NullString]::Value)
      } else {
        [IO.File]::Delete($entry.file)
      }
    } catch {
      $failed.Add($entry.file)
      if ($entry.before) { $failed.Add($entry.backup) }
    }
  }
  if ($failed.Count) { throw ("Rollback incomplete. Inspect these locations before retrying: " + ($failed -join ", ")) }
}

function Install-OwnedFile($ownership, [string]$key, [scriptblock]$writer) {
  $ownership.record.hashes[$key] = Set-CheckedFile $ownership $ownership.files[$key] $ownership.original[$key] $writer
}

function Invoke-InstallCore([string]$srcExe, [string]$dir, [bool]$path, [bool]$menu, [bool]$desktop) {
  $dir = Get-SafePath $dir
  $ownership = Get-Ownership $dir $menu $desktop $false
  try {
    $log = Publish-OwnedFiles $ownership $srcExe $dir $path $menu $desktop
    foreach ($entry in $ownership.changes) {
      if ((Get-FileDigest $entry.file) -ne $entry.after) { throw ("File changed during setup: " + $entry.file) }
    }
    $json = ConvertTo-Json -InputObject $ownership.record -Compress
    $null = Set-CheckedFile $ownership $ownership.manifest $ownership.digest { param($file) [IO.File]::WriteAllText($file, $json) }
  } catch {
    $detail = $_.Exception.Message
    try { Undo-InstallChanges $ownership } catch { throw ($detail + " " + $_.Exception.Message) }
    throw $detail
  }
  foreach ($entry in $ownership.changes) {
    if (-not $entry.before) { continue }
    try {
      if ((Get-FileDigest $entry.backup) -ne $entry.before) { throw "Backup changed." }
      [IO.File]::Delete($entry.backup)
    } catch { Write-InstallLog ("Inspect retained setup backup: " + $entry.backup) }
  }
  Write-InstallLog "Installed tracked files in $dir."
  return $log
}

function Publish-OwnedFiles($ownership, [string]$srcExe, [string]$dir, [bool]$path, [bool]$menu, [bool]$desktop) {
  $target = $ownership.files.exe
  if (-not [IO.File]::Exists($srcExe)) { throw "Source executable missing: $srcExe" }
  if ([IO.Path]::GetFullPath($srcExe) -eq $target) { throw "Run the installer from a separate location." }
  Install-OwnedFile $ownership "exe" { param($file) [IO.File]::Copy($srcExe, $file) }
  $log = @("Installed: $target")
  $iconPath = ""
  if ($IconBytes.Length -gt 0) {
    $iconPath = $ownership.files.icon
    Install-OwnedFile $ownership "icon" { param($file) [IO.File]::WriteAllBytes($file, $IconBytes) }
  }
  $launcherPath = $ownership.files.launcher
  $launcher = @'
Option Explicit
Dim fso, shell, exe, args, i
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
exe = fso.BuildPath(fso.GetParentFolderName(WScript.ScriptFullName), "opencomms.exe")
If Not fso.FileExists(exe) Then
  MsgBox "OpenComms is missing from its installation folder.", 16, "OpenComms"
  WScript.Quit 1
End If
args = ""
For i = 0 To WScript.Arguments.Count - 1
  args = args & " " & Chr(34) & Replace(WScript.Arguments(i), Chr(34), Chr(34) & Chr(34)) & Chr(34)
Next
shell.CurrentDirectory = fso.GetParentFolderName(exe)
shell.Run Chr(34) & exe & Chr(34) & args, 0, False
'@
  Install-OwnedFile $ownership "launcher" { param($file) [IO.File]::WriteAllText($file, $launcher, [Text.Encoding]::ASCII) }
  $wscript = Join-Path $env:WINDIR "System32\wscript.exe"
  $launchArgs = '"' + $launcherPath + '" gui'
  $makeShortcut = { param($file) New-Shortcut $file $wscript $launchArgs "OpenComms" $iconPath $dir }
  if ($menu) {
    Install-OwnedFile $ownership "menu" $makeShortcut
    Install-OwnedFile $ownership "uninstall" { param($file) New-Shortcut $file $target "uninstall-self --prompt" "Uninstall OpenComms" $iconPath $dir }
    $log += "Created Start Menu shortcuts."
  }
  if ($desktop) {
    Install-OwnedFile $ownership "desktop" $makeShortcut
    $log += "Created a desktop shortcut."
  }
  if ($path -and (Add-ToUserPath $dir $ownership)) {
    $ownership.record.addedPath = $true
    $log += "Added to the user PATH."
  }
  return $log
}

function Invoke-UninstallCore([string]$dir) {
  $dir = Get-SafePath $dir
  $ownership = Get-Ownership $dir $false $false $true
  if ($ownership.record.addedPath) { Remove-FromUserPath $dir }
  # Leave the executable and receipt available until other cleanup succeeds.
  foreach ($key in @("desktop","menu","uninstall","launcher","icon","exe")) {
    if (-not $ownership.record.hashes[$key]) { continue }
    $file = $ownership.files[$key]
    $digest = Get-FileDigest $file
    if (-not $digest) { continue }
    if ($digest -ne $ownership.record.hashes[$key]) { throw "File changed during uninstall: $file" }
    [IO.File]::Delete($file)
  }
  if ((Get-FileDigest $ownership.manifest) -ne $ownership.digest) { throw "Setup receipt changed during uninstall." }
  [IO.File]::Delete($ownership.manifest)
  Write-InstallLog "Uninstalled tracked files from $dir. All other files and directories were preserved."
}

Write-InstallLog "Wizard started. Source=$SourceExe InstallDir=$InstallDir"
if ($Uninstall) {
  if ($Prompt -and -not $TestCore) {
    Add-Type -AssemblyName System.Windows.Forms | Out-Null
    $answer = [System.Windows.Forms.MessageBox]::Show("Remove the OpenComms files installed by the wizard in $InstallDir?", "Uninstall OpenComms", "YesNo", "Question", "Button2")
    if ($answer -ne "Yes") { Write-InstallLog "Uninstall cancelled."; return }
  }
  if ($ParentId -gt 0) {
    $owner = Get-Process -Id $ParentId -ErrorAction SilentlyContinue
    if ($owner -and -not $owner.WaitForExit(15000)) { throw "Close OpenComms and retry uninstall." }
  }
  Invoke-UninstallCore $InstallDir
  return
}

if ($TestCore) {
  Invoke-InstallCore $SourceExe $InstallDir $false $false $false
  return
}

Add-Type -AssemblyName System.Windows.Forms | Out-Null
Add-Type -AssemblyName System.Drawing | Out-Null

$script:page   = [System.Drawing.ColorTranslator]::FromHtml("#111111")
$script:card   = [System.Drawing.ColorTranslator]::FromHtml("#1c1c1c")
$script:nested = [System.Drawing.ColorTranslator]::FromHtml("#272727")
$script:border = [System.Drawing.ColorTranslator]::FromHtml("#333333")
$script:text   = [System.Drawing.ColorTranslator]::FromHtml("#e8e8e8")
$script:muted  = [System.Drawing.ColorTranslator]::FromHtml("#9a9a9a")
$script:good   = [System.Drawing.ColorTranslator]::FromHtml("#7fa878")
$script:bad    = [System.Drawing.ColorTranslator]::FromHtml("#a86b6b")

$script:state = @{ step = 0; dir = Get-DefaultInstallDir; log = @() }

$form = New-Object System.Windows.Forms.Form
$form.Text = "OpenComms Setup"
$form.ClientSize = New-Object System.Drawing.Size(648, 450)
$form.StartPosition = "CenterScreen"
$form.BackColor = $script:page
$form.ForeColor = $script:text
$form.FormBorderStyle = "FixedDialog"
$form.MaximizeBox = $false
$form.Font = New-Object System.Drawing.Font("Segoe UI", 9.5)

function New-Card([System.Windows.Forms.Control]$parent, [int]$x, [int]$y, [int]$w, [int]$h) {
  $p = New-Object System.Windows.Forms.Panel
  $p.Location = New-Object System.Drawing.Point($x, $y)
  $p.Size = New-Object System.Drawing.Size($w, $h)
  $p.BackColor = $script:card
  $p.BorderStyle = "FixedSingle"
  $parent.Controls.Add($p)
  return $p
}

function New-Label([System.Windows.Forms.Control]$parent, [string]$text, [int]$x, [int]$y, [int]$w, [int]$h, [System.Drawing.Color]$color, [bool]$bold) {
  $l = New-Object System.Windows.Forms.Label
  $l.Text = $text
  $l.Location = New-Object System.Drawing.Point($x, $y)
  $l.Size = New-Object System.Drawing.Size($w, $h)
  $l.ForeColor = $color
  $l.BackColor = [System.Drawing.Color]::Transparent
  if ($bold) { $l.Font = New-Object System.Drawing.Font($form.Font, [System.Drawing.FontStyle]::Bold) }
  $parent.Controls.Add($l)
  return $l
}

$title = New-Label $form "OpenComms" 24 14 100 24 $script:text $true
$titleSub = New-Label $form "Multi-agent communication for coding agents" 128 14 490 24 $script:muted $false

$card = New-Card $form 24 46 600 330
$body = New-Label $card "" 16 16 566 290 $script:text $false
$body.AutoSize = $false
$body.Height = 290

$pathCheck = New-Object System.Windows.Forms.CheckBox
$pathCheck.Text = "Add opencomms.exe to the user PATH (recommended)"
$pathCheck.Checked = $true
$pathCheck.ForeColor = $script:text
$pathCheck.BackColor = [System.Drawing.Color]::Transparent
$pathCheck.Location = New-Object System.Drawing.Point(16, 144)
$pathCheck.AutoSize = $true
$card.Controls.Add($pathCheck)

$menuCheck = New-Object System.Windows.Forms.CheckBox
$menuCheck.Text = "Create Start Menu shortcuts (console + uninstall)"
$menuCheck.Checked = $true
$menuCheck.ForeColor = $script:text
$menuCheck.BackColor = [System.Drawing.Color]::Transparent
$menuCheck.Location = New-Object System.Drawing.Point(16, 176)
$menuCheck.AutoSize = $true
$card.Controls.Add($menuCheck)

$deskCheck = New-Object System.Windows.Forms.CheckBox
$deskCheck.Text = "Create a desktop shortcut (with the OpenComms icon)"
$deskCheck.Checked = $true
$deskCheck.ForeColor = $script:text
$deskCheck.BackColor = [System.Drawing.Color]::Transparent
$deskCheck.Location = New-Object System.Drawing.Point(16, 208)
$deskCheck.AutoSize = $true
$card.Controls.Add($deskCheck)

$dirLabel = New-Label $card "Install location:" 16 70 200 22 $script:muted $false
$dirBox = New-Object System.Windows.Forms.TextBox
$dirBox.Location = New-Object System.Drawing.Point(16, 94)
$dirBox.Size = New-Object System.Drawing.Size(460, 24)
$dirBox.BackColor = $script:nested
$dirBox.ForeColor = $script:text
$dirBox.BorderStyle = "FixedSingle"
$dirBox.Text = $state.dir
$card.Controls.Add($dirBox)

$browse = New-Object System.Windows.Forms.Button
$browse.Text = "Browse..."
$browse.Location = New-Object System.Drawing.Point(486, 93)
$browse.Size = New-Object System.Drawing.Size(90, 26)
$browse.BackColor = $script:nested
$browse.ForeColor = $script:text
$browse.FlatAppearance.BorderColor = $script:border
$browse.FlatStyle = "Flat"
$card.Controls.Add($browse)

$back = New-Object System.Windows.Forms.Button
$back.Text = "Back"
$back.Location = New-Object System.Drawing.Point(348, 400)
$back.Size = New-Object System.Drawing.Size(80, 30)
$back.BackColor = $script:nested
$back.ForeColor = $script:text
$back.FlatAppearance.BorderColor = $script:border
$back.FlatStyle = "Flat"
$back.Enabled = $false
$form.Controls.Add($back)

$next = New-Object System.Windows.Forms.Button
$next.Text = "Next"
$next.Location = New-Object System.Drawing.Point(436, 400)
$next.Size = New-Object System.Drawing.Size(80, 30)
$next.BackColor = $script:nested
$next.ForeColor = $script:text
$next.FlatAppearance.BorderColor = $script:border
$next.FlatStyle = "Flat"
$form.Controls.Add($next)

$cancel = New-Object System.Windows.Forms.Button
$cancel.Text = "Cancel"
$cancel.Location = New-Object System.Drawing.Point(524, 400)
$cancel.Size = New-Object System.Drawing.Size(80, 30)
$cancel.BackColor = $script:nested
$cancel.ForeColor = $script:text
$cancel.FlatAppearance.BorderColor = $script:border
$cancel.FlatStyle = "Flat"
$form.Controls.Add($cancel)

function Show-Welcome {
  $body.Height = 290
  $dirBox.Visible = $false; $dirLabel.Visible = $false; $browse.Visible = $false
  $pathCheck.Visible = $false; $menuCheck.Visible = $false; $deskCheck.Visible = $false
  $back.Enabled = $false; $next.Text = "Next"
  $body.Text = "OpenComms links the agent sessions you already have open - OpenCode, Claude Code, Claude Desktop, Codex - into shared multi-agent channels. Provider sessions stay yours; OpenComms only coordinates them." + [Environment]::NewLine + [Environment]::NewLine + "This wizard will:" + [Environment]::NewLine + "  1. Install opencomms.exe (the CLI + local console server)" + [Environment]::NewLine + "  2. Optionally add it to your user PATH" + [Environment]::NewLine + "  3. Create Start Menu / desktop shortcuts" + [Environment]::NewLine + [Environment]::NewLine + "The default location is in your user profile. The Start Menu option includes an uninstall shortcut."
}

function Show-Location {
  $body.Height = 44
  $dirBox.Visible = $true; $dirLabel.Visible = $true; $browse.Visible = $true
  $pathCheck.Visible = $true; $menuCheck.Visible = $true; $deskCheck.Visible = $true
  $back.Enabled = $true; $next.Text = "Install"
  $body.Text = "Choose where to install opencomms.exe, then pick the integration options."
}

function Show-Installing {
  $body.Height = 290
  $body.Text = "Installing OpenComms..."
  $dirBox.Visible = $false; $dirLabel.Visible = $false; $browse.Visible = $false
  $pathCheck.Visible = $false; $menuCheck.Visible = $false; $deskCheck.Visible = $false
  $back.Enabled = $false; $next.Enabled = $false; $next.Text = "Installing..."
  $form.Refresh()
  try {
    $state.log = Invoke-InstallCore $SourceExe $dirBox.Text $pathCheck.Checked $menuCheck.Checked $deskCheck.Checked
    Show-Done
  } catch {
    Write-InstallLog ("Installation failed: " + $_.Exception.Message)
    [System.Windows.Forms.MessageBox]::Show($form, $_.Exception.Message, "Installation failed", "OK", "Error") | Out-Null
    $script:state.step = 1
    $next.Enabled = $true
    Show-Location
  }
}

function Show-Done {
  $next.Text = "Finish"
  $next.Enabled = $true
  $next.Visible = $true
  $body.ForeColor = $script:text
  $summary = ($state.log | ForEach-Object { "  " + $_ }) -join [Environment]::NewLine
  $body.Text = "OpenComms is installed." + [Environment]::NewLine + $summary + [Environment]::NewLine + [Environment]::NewLine + "Run 'opencomms gui' (or use the shortcut) for the local console. 'opencomms doctor' checks any project."
}

$browse.Add_Click({
  $fbd = New-Object System.Windows.Forms.FolderBrowserDialog
  $fbd.SelectedPath = $dirBox.Text
  if ($fbd.ShowDialog($form) -eq "OK") { $dirBox.Text = $fbd.SelectedPath }
})

$back.Add_Click({
  $script:state.step = 0
  Show-Welcome
})

$cancel.Add_Click({ $form.Close() })

$next.Add_Click({
  switch ($script:state.step) {
    0 {
      $script:state.step = 1
      Show-Location
    }
    1 {
      if ([string]::IsNullOrWhiteSpace($dirBox.Text)) {
        [System.Windows.Forms.MessageBox]::Show($form, "Choose an install folder.", "OpenComms Setup") | Out-Null
        return
      }
      $script:state.step = 2
      Show-Installing
    }
    2 {
      $form.Close()
    }
  }
})

Show-Welcome
[void]$form.ShowDialog()
`
