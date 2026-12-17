; OpenComms per-user Windows installer.
; Build with Inno Setup 6 (ISCC.exe), after scripts/build-exe.mjs has created
; dist-release/opencomms.exe. No elevation is required and uninstall only
; removes files tracked by Inno. Users may keep project data even under {app}.

#define AppName "OpenComms"
; Default AppVersion = the build script always passes /DAppVersion=<package.json
; version> (scripts/build-installer.mjs); this fallback only applies to manual
; ISCC runs. Keep in lockstep with package.json when bumping by hand.
#ifndef AppVersion
#define AppVersion "1.6.0"
#endif
#define AppPublisher "OpenComms"
#define AppExeName "opencomms.exe"

[Setup]
AppId={{B1E8B7CF-4A9D-4E16-9D3B-0000C0A22026}
AppName={#AppName}
AppVersion={#AppVersion}
AppPublisher={#AppPublisher}
DefaultDirName={localappdata}\Programs\OpenComms
DefaultGroupName={#AppName}
DisableProgramGroupPage=no
PrivilegesRequired=lowest
OutputDir=..\dist-release
OutputBaseFilename=OpenComms-Setup-{#AppVersion}
SetupIconFile=..\assets\opencomms.ico
UninstallDisplayIcon={app}\icon.ico
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
ChangesEnvironment=yes
ArchitecturesInstallIn64BitMode=x64
; Keep upgrades clean and do not use an elevation-only install mode.
UsePreviousAppDir=yes
CloseApplications=no

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; GroupDescription: "Shortcuts:"
Name: "addtopath"; Description: "Add opencomms.exe to the user PATH"; GroupDescription: "Integration options:"; Flags: unchecked

[Files]
Source: "..\dist-release\opencomms.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\assets\opencomms.ico"; DestDir: "{app}"; DestName: "icon.ico"; Flags: ignoreversion
Source: "OpenComms.vbs"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{group}\OpenComms"; Filename: "{sys}\wscript.exe"; Parameters: "{code:Quote|{app}\OpenComms.vbs} gui"; WorkingDir: "{app}"; IconFilename: "{app}\icon.ico"; Comment: "OpenComms local session console"
Name: "{group}\Uninstall OpenComms"; Filename: "{uninstallexe}"; IconFilename: "{app}\icon.ico"; Comment: "Uninstall OpenComms without deleting project data"
Name: "{autodesktop}\OpenComms"; Filename: "{sys}\wscript.exe"; Parameters: "{code:Quote|{app}\OpenComms.vbs} gui"; WorkingDir: "{app}"; IconFilename: "{app}\icon.ico"; Tasks: desktopicon; Comment: "OpenComms local session console"

[Code]
function Quote(Param: String): String;
begin
  Result := '"' + Param + '"';
end;

const
  EnvKey = 'Environment';
  MarkerKey = 'Software\OpenComms';
  MarkerValue = 'AddedPathByInstaller';
  InnoKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{B1E8B7CF-4A9D-4E16-9D3B-0000C0A22026}_is1';

function GetInstallAttributes(Path: String): Longint;
  external 'GetFileAttributesW@kernel32.dll stdcall';

function IsLinked(Path: String): Boolean;
var
  Parent: String;
  Attributes: Longint;
begin
  Result := True;
  while Path <> '' do begin
    Attributes := GetInstallAttributes(Path);
    if (Attributes <> -1) and ((Attributes and $400) <> 0) then Exit;
    Parent := ExtractFileDir(Path);
    if Parent = Path then Break;
    Path := Parent;
  end;
  Result := False;
end;

function PathEquals(A, B: String): Boolean;
begin
  Result := CompareText(RemoveBackslashUnlessRoot(Trim(A)), RemoveBackslashUnlessRoot(Trim(B))) = 0;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  AppDir, Previous, Exe, Icon, Launcher, DesktopLink, MenuLink, UninstallLink: String;
begin
  AppDir := ExpandConstant('{app}');
  Exe := AppDir + '\opencomms.exe';
  Icon := AppDir + '\icon.ico';
  Launcher := AppDir + '\OpenComms.vbs';
  DesktopLink := ExpandConstant('{autodesktop}\OpenComms.lnk');
  MenuLink := ExpandConstant('{group}\OpenComms.lnk');
  UninstallLink := ExpandConstant('{group}\Uninstall OpenComms.lnk');
  Result := 'Choose a local, unlinked installation folder below the drive root. Avoid semicolons and percent signs.';
  if (Length(AppDir) <= 3) or (Copy(AppDir, 2, 2) <> ':\') or
     (Pos(';', AppDir) > 0) or (Pos('%', AppDir) > 0) or
     IsLinked(Exe) or IsLinked(Icon) or IsLinked(Launcher) or
     IsLinked(MenuLink) or IsLinked(UninstallLink) or
     (WizardIsTaskSelected('desktopicon') and IsLinked(DesktopLink)) then Exit;
  Result := 'A wizard installation exists here. Use its uninstall shortcut first or choose a different folder.';
  if FileExists(AppDir + '\opencomms-wizard.json') then Exit;
  if RegQueryStringValue(HKCU, InnoKey, 'Inno Setup: App Path', Previous) then begin
    Result := 'Upgrade in the existing OpenComms folder or uninstall the previous installation first.';
    if not PathEquals(Previous, AppDir) then Exit;
  end else begin
    Result := 'OpenComms files or shortcuts already exist. Inspect those files before continuing.';
    if FileExists(Exe) or FileExists(Icon) or FileExists(Launcher) or
       FileExists(MenuLink) or FileExists(UninstallLink) or
       (WizardIsTaskSelected('desktopicon') and FileExists(DesktopLink)) then Exit;
  end;
  Result := '';
end;

function PathContains(Existing, Wanted: String): Boolean;
var
  Separator, Part: String;
begin
  Result := False;
  while Existing <> '' do begin
    Separator := ';';
    Part := Existing;
    if Pos(Separator, Existing) > 0 then begin
      Part := Copy(Existing, 1, Pos(Separator, Existing) - 1);
      Delete(Existing, 1, Pos(Separator, Existing));
    end else Existing := '';
    if PathEquals(Part, Wanted) then begin
      Result := True;
      Exit;
    end;
  end;
end;

procedure AddUserPath;
var
  Existing, Parts: String;
begin
  if not RegQueryStringValue(HKCU, EnvKey, 'Path', Existing) then Existing := '';
  Parts := Existing;
  if not PathContains(Existing, ExpandConstant('{app}')) then begin
    if Parts <> '' then Parts := Parts + ';';
    Parts := Parts + ExpandConstant('{app}');
    if RegWriteExpandStringValue(HKCU, EnvKey, 'Path', Parts) then
      RegWriteStringValue(HKCU, MarkerKey, MarkerValue, ExpandConstant('{app}'));
  end;
end;

procedure RemoveUserPath;
var
  Existing, Cleaned, Part: String;
  Separator: Integer;
  Kept, Removed: Boolean;
begin
  if not RegQueryStringValue(HKCU, MarkerKey, MarkerValue, Part) then Exit;
  if not PathEquals(Part, ExpandConstant('{app}')) then Exit;
  if not RegQueryStringValue(HKCU, EnvKey, 'Path', Existing) then Exit;
  Cleaned := '';
  Kept := False;
  Removed := False;
  repeat
    Separator := Pos(';', Existing);
    if Separator > 0 then begin
      Part := Copy(Existing, 1, Separator - 1);
      Delete(Existing, 1, Separator);
    end else begin
      Part := Existing;
      Existing := '';
    end;
    if (not Removed) and (Part = ExpandConstant('{app}')) then
      Removed := True
    else begin
      if Kept then Cleaned := Cleaned + ';';
      Cleaned := Cleaned + Part;
      Kept := True;
    end;
  until Separator = 0;
  if Removed then RegWriteExpandStringValue(HKCU, EnvKey, 'Path', Cleaned);
  RegDeleteValue(HKCU, MarkerKey, MarkerValue);
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if (CurStep = ssPostInstall) and WizardIsTaskSelected('addtopath') then AddUserPath;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usPostUninstall then RemoveUserPath;
end;
