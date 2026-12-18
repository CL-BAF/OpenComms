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
; Both checks are necessary. Installation mode alone still permits 32-bit hosts.
#if VER >= EncodeVer(6, 3, 0)
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
#else
ArchitecturesAllowed=x64
ArchitecturesInstallIn64BitMode=x64
#endif
; Keep upgrades clean and do not use an elevation-only install mode.
UsePreviousAppDir=yes
CloseApplications=no

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; GroupDescription: "Shortcuts:"
Name: "addtopath"; Description: "Add opencomms.exe to the user PATH"; GroupDescription: "Integration options:"; Flags: unchecked

[Files]
; Keep first so an upgrade can compare the bundled notice without unpacking
; the executable from this solid archive.
Source: "..\LICENSE"; DestDir: "{app}"; Flags: onlyifdoesntexist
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
  CreatedMarkerValue = 'CreatedPathByInstaller';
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
  AppDir, Previous, Exe, Icon, Launcher, Notice, DesktopLink, MenuLink, UninstallLink: String;
begin
  AppDir := ExpandConstant('{app}');
  Exe := AppDir + '\opencomms.exe';
  Icon := AppDir + '\icon.ico';
  Launcher := AppDir + '\OpenComms.vbs';
  Notice := AppDir + '\LICENSE';
  DesktopLink := ExpandConstant('{autodesktop}\OpenComms.lnk');
  MenuLink := ExpandConstant('{group}\OpenComms.lnk');
  UninstallLink := ExpandConstant('{group}\Uninstall OpenComms.lnk');
  Result := 'Choose a local, unlinked installation folder below the drive root. Avoid semicolons and percent signs.';
  if (Length(AppDir) <= 3) or (Copy(AppDir, 2, 2) <> ':\') or
     (Pos(';', AppDir) > 0) or (Pos('%', AppDir) > 0) or
     IsLinked(Exe) or IsLinked(Icon) or IsLinked(Launcher) or IsLinked(Notice) or
     IsLinked(MenuLink) or IsLinked(UninstallLink) or
     (WizardIsTaskSelected('desktopicon') and IsLinked(DesktopLink)) then Exit;
  Result := 'A wizard installation exists here. Use its uninstall shortcut first or choose a different folder.';
  if FileExists(AppDir + '\opencomms-wizard.json') then Exit;
  Result := 'A directory named LICENSE exists in this folder. Choose another installation folder.';
  if DirExists(Notice) then Exit;
  if RegQueryStringValue(HKCU, InnoKey, 'Inno Setup: App Path', Previous) then begin
    Result := 'Upgrade in the existing OpenComms folder or uninstall the previous installation first.';
    if not PathEquals(Previous, AppDir) then Exit;
    if FileExists(Notice) then begin
      Result := 'Cannot verify the existing LICENSE. Inspect and preserve it before retrying this upgrade.';
      try
        ExtractTemporaryFile('LICENSE');
        if GetSHA256OfFile(Notice) <> GetSHA256OfFile(ExpandConstant('{tmp}\LICENSE')) then Exit;
      except
        Exit;
      end;
    end;
  end else begin
    Result := 'OpenComms files or shortcuts already exist. Inspect those files before continuing.';
    if FileExists(Exe) or FileExists(Icon) or FileExists(Launcher) or FileExists(Notice) or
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

{ Enumerate first so an unsupported or unreadable value is never treated as absent. }
function ReadUserPath(var Existing: String; var Present: Boolean): Boolean;
var
  Names: TArrayOfString;
  I: Integer;
begin
  Result := False;
  Existing := '';
  Present := False;
  if not RegGetValueNames(HKCU, EnvKey, Names) then Exit;
  for I := 0 to GetArrayLength(Names) - 1 do begin
    if CompareText(Names[I], 'Path') = 0 then begin
      Present := True;
      Result := RegQueryStringValue(HKCU, EnvKey, 'Path', Existing);
      Exit;
    end;
  end;
  Result := True;
end;

function UserPathUnchanged(Original: String; HadPath: Boolean): Boolean;
var
  Current: String;
  Present: Boolean;
begin
  Result := False;
  if not ReadUserPath(Current, Present) then Exit;
  Result := (Present = HadPath) and (Current = Original);
end;

function AddUserPath: Boolean;
var
  Existing, Parts, Marker: String;
  HadPath, Recorded: Boolean;
begin
  Result := False;
  if not ReadUserPath(Existing, HadPath) then Exit;
  if PathContains(Existing, ExpandConstant('{app}')) then begin
    Result := True;
    Exit;
  end;
  if RegValueExists(HKCU, MarkerKey, MarkerValue) or
     RegValueExists(HKCU, MarkerKey, CreatedMarkerValue) then Exit;

  Parts := Existing;
  if Parts <> '' then Parts := Parts + ';';
  Parts := Parts + ExpandConstant('{app}');
  if HadPath then begin
    Marker := MarkerValue;
    Recorded := RegWriteStringValue(HKCU, MarkerKey, MarkerValue, ExpandConstant('{app}'));
  end else begin
    Marker := CreatedMarkerValue;
    Recorded := RegWriteStringValue(HKCU, MarkerKey, CreatedMarkerValue, ExpandConstant('{app}'));
  end;
  if not Recorded then Exit;
  { RegWriteStringValue preserves an existing REG_EXPAND_SZ as well as REG_SZ. }
  if UserPathUnchanged(Existing, HadPath) then
    Result := RegWriteStringValue(HKCU, EnvKey, 'Path', Parts);
  if not Result then RegDeleteValue(HKCU, MarkerKey, Marker);
end;

procedure RemoveUserPath;
var
  Existing, Original, Cleaned, Part, OwnedPath, Marker: String;
  Separator: Integer;
  Kept, Removed, HadPath: Boolean;
begin
  Marker := MarkerValue;
  if not RegQueryStringValue(HKCU, MarkerKey, Marker, OwnedPath) then begin
    Marker := CreatedMarkerValue;
    if not RegQueryStringValue(HKCU, MarkerKey, Marker, OwnedPath) then Exit;
  end;
  if not PathEquals(OwnedPath, ExpandConstant('{app}')) then Exit;
  if not ReadUserPath(Existing, HadPath) then Exit;
  Original := Existing;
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
    if (not Removed) and (Part = OwnedPath) then
      Removed := True
    else begin
      if Kept then Cleaned := Cleaned + ';';
      Cleaned := Cleaned + Part;
      Kept := True;
    end;
  until Separator = 0;
  if Removed then begin
    if not UserPathUnchanged(Original, HadPath) then Exit;
    if (Marker = CreatedMarkerValue) and (not Kept) then begin
      if not RegDeleteValue(HKCU, EnvKey, 'Path') then Exit;
    end else begin
      if not RegWriteStringValue(HKCU, EnvKey, 'Path', Cleaned) then Exit;
    end;
  end;
  RegDeleteValue(HKCU, MarkerKey, Marker);
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if (CurStep = ssPostInstall) and WizardIsTaskSelected('addtopath') then begin
    if not AddUserPath then begin
      Log('Could not safely add the OpenComms directory to the user PATH.');
      SuppressibleMsgBox('OpenComms was installed. The user PATH could not be updated safely. Check the user environment and existing installer records.', mbInformation, MB_OK, IDOK);
    end;
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usPostUninstall then RemoveUserPath;
end;
