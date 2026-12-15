[Setup]
AppId={code:InstanceId}
AppName=T3
AppVersion={#ReleaseVersion}
DefaultDirName={code:DefaultInstallDirectory}
AppendDefaultDirName=no
DirExistsWarning=no
UsePreviousAppDir=no
UsePreviousLanguage=no
UsePreviousTasks=no
DisableProgramGroupPage=yes
DisableDirPage=no
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
CloseApplications=no
RestartApplications=no
SetupMutex=T3_Installer
SetupIconFile=..\t3-launcher\t3.ico
UninstallDisplayIcon={app}\versions\{#ReleaseVersion}\T3.exe
OutputDir={#OutputPath}
OutputBaseFilename=T3-{#ReleaseVersion}-windows-x64-Setup
Compression=none
WizardStyle=modern

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"
Name: "chinesesimplified"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"

[CustomMessages]
english.UpgradePrompt=T3 is already installed here. Confirm all pending phone changes have synced before continuing. Upgrade or repair this installation and keep its library?
chinesesimplified.UpgradePrompt=此目录已有 T3。请先确认手机的待同步工作已全部同步。是否升级或修复此安装并保留资料库？
english.PrepareTitle=Preparing T3
chinesesimplified.PrepareTitle=正在准备 T3
english.PrepareDetail=Preparing and checking the package. This may take a few minutes.
chinesesimplified.PrepareDetail=正在准备并检查安装包，可能需要几分钟。
english.InstallFailure=Installation did not complete. Details: %1
chinesesimplified.InstallFailure=安装未完成。详情见：%1
english.UninstallFailure=Exit T3 from its tray icon, then try uninstalling again. Your library is kept.
chinesesimplified.UninstallFailure=请先从托盘退出 T3，再重新卸载。卸载会保留资料库。
english.AlreadyInstalled=Select an empty directory or an existing T3 installation.
chinesesimplified.AlreadyInstalled=请选择空目录或已安装 T3 的目录。
english.NestedInstall=This folder is inside an existing T3 installation. Select the installation folder itself: %1
chinesesimplified.NestedInstall=所选目录位于已有 T3 安装内。请直接选择安装根目录：%1

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"

[Files]
Source: "{#WindowsZip}"; DestName: "T3-payload.zip"; Flags: dontcopy
Source: "Apply-WindowsPackage.ps1"; Flags: dontcopy
Source: "Install.ps1"; Flags: dontcopy
Source: "lifecycle.ps1"; Flags: dontcopy
Source: "WindowsPathPolicy.cs"; Flags: dontcopy

[Registry]
Root: HKCU; Subkey: "Software\TagTraceTrove\Setup"; ValueType: string; ValueName: "LastDirectory"; ValueData: "{app}"

[Run]
Filename: "{app}\versions\{#ReleaseVersion}\T3.exe"; Description: "{cm:LaunchProgram,T3}"; Flags: nowait postinstall skipifsilent

[Code]
var
  WizardInitialized: Boolean;
  ConfirmedRoot: String;

procedure InitializeWizard;
begin
  WizardInitialized := True;
end;

function PowerShell: String;
begin
  Result := ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe');
end;

function InstanceId(Param: String): String;
begin
  if not WizardInitialized then
    Result := ''
  else
    Result := 'TagTraceTrove-' + GetSHA256OfString(Lowercase(WizardDirValue));
end;

function DefaultInstallDirectory(Param: String): String;
var
  Saved: String;
begin
  Result := ExtractFileDir(ExpandConstant('{srcexe}'));
  if FileExists(AddBackslash(Result) + 'installation.json') then exit;
  Result := ExpandConstant('{localappdata}\T3');
  if RegQueryStringValue(HKCU, 'Software\TagTraceTrove\Setup', 'LastDirectory', Saved) and
     FileExists(AddBackslash(Saved) + 'installation.json') then
    Result := Saved;
end;

function CheckInstallDirectory(Root: String): String;
var
  Parent, Child: String;
begin
  Result := '';
  Root := RemoveBackslashUnlessRoot(ExpandFileName(Root));
  Child := Root;
  Parent := ExtractFileDir(Child);
  while (Parent <> '') and (Parent <> Child) do
  begin
    if FileExists(AddBackslash(Parent) + 'installation.json') then
    begin
      Result := FmtMessage(CustomMessage('NestedInstall'), [Parent]);
      exit;
    end;
    Child := Parent;
    Parent := ExtractFileDir(Child);
  end;
  if FileExists(AddBackslash(Root) + 'installation.json') and
     (CompareText(ConfirmedRoot, Root) <> 0) then
  begin
    if not (WizardSilent and (ExpandConstant('{param:T3UPGRADE|0}') = '1')) and
       (SuppressibleMsgBox(CustomMessage('UpgradePrompt'), mbConfirmation, MB_YESNO, IDNO) <> IDYES) then
      Result := CustomMessage('AlreadyInstalled')
    else
      ConfirmedRoot := Root;
  end;
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  ErrorText: String;
begin
  Result := True;
  if CurPageID <> wpSelectDir then exit;
  ConfirmedRoot := '';
  ErrorText := CheckInstallDirectory(WizardDirValue);
  Result := ErrorText = '';
  if not Result and (ErrorText <> CustomMessage('AlreadyInstalled')) and not WizardSilent then
    MsgBox(ErrorText, mbError, MB_OK);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Root, Temp, LogPath, Args, Command, Options: String;
  Code: Integer;
  Progress: TOutputMarqueeProgressWizardPage;
begin
  Root := ExpandConstant('{app}');
  Result := CheckInstallDirectory(Root);
  if Result <> '' then exit;
  Progress := CreateOutputMarqueeProgressPage(CustomMessage('PrepareTitle'), CustomMessage('PrepareDetail'));
  Progress.Show;
  try
    Temp := ExpandConstant('{tmp}');
    LogPath := ExpandConstant('{localappdata}\T3-setup.log');
    try
      ExtractTemporaryFile('T3-payload.zip');
      ExtractTemporaryFile('Apply-WindowsPackage.ps1');
      ExtractTemporaryFile('Install.ps1');
      ExtractTemporaryFile('lifecycle.ps1');
      ExtractTemporaryFile('WindowsPathPolicy.cs');
      Options := ' -StopRunning -StartMenu';
      if not WizardIsTaskSelected('desktopicon') then
        Options := Options + ' -NoShortcut';
      Args := '-Package "' + Temp + '\T3-payload.zip" -InstallRoot "' + Root +
        '" -Version "{#ReleaseVersion}" -Sha256 "{#ZipSHA256}" -LogPath "' + LogPath + '"' + Options;
      Command := '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' +
        Temp + '\Apply-WindowsPackage.ps1" ' + Args;
      if not Exec(PowerShell, Command, Temp, SW_HIDE, ewWaitUntilTerminated, Code) or (Code <> 0) then
        Result := FmtMessage(CustomMessage('InstallFailure'), [LogPath]);
    except
      Result := FmtMessage(CustomMessage('InstallFailure'), [LogPath]);
    end;
  finally
    Progress.Hide;
  end;
end;

function InitializeUninstall: Boolean;
var
  Root, Script, Args: String;
  Code: Integer;
begin
  Root := ExpandConstant('{app}');
  Script := AddBackslash(Root) + 'Uninstall.ps1';
  Result := not FileExists(Script);
  if not Result then
  begin
    Args := '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + Script +
      '" -InstallRoot "' + Root + '"';
    Result := Exec(PowerShell, Args, Root, SW_HIDE, ewWaitUntilTerminated, Code) and (Code = 0);
  end;
  if not Result then
    SuppressibleMsgBox(CustomMessage('UninstallFailure'), mbError, MB_OK, IDOK);
end;
