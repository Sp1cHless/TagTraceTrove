$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
# Setup can inherit PSModulePath from PowerShell 7. Prefer the host's own cmdlets.
$env:PSModulePath = (Join-Path $PSHOME 'Modules') + [IO.Path]::PathSeparator + $env:PSModulePath
if (-not ('T3Paths.WindowsPathPolicy' -as [type])) {
    Add-Type -Path (Join-Path $PSScriptRoot 'WindowsPathPolicy.cs')
}
function Get-T3FullPath([string]$Path) { return [IO.Path]::GetFullPath($Path).TrimEnd('\') }
function Assert-T3Child([string]$Path, [string]$Parent) {
    $full = Get-T3FullPath $Path
    $root = Get-T3FullPath $Parent
    if (-not $full.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)) { throw "Path is outside expected directory: $full" }
    # Cloud placeholders keep their local path; junctions and other redirected paths are rejected.
    $current = $full
    while ($current.Length -ge $root.Length) {
        if ([IO.Directory]::Exists($current) -or [IO.File]::Exists($current)) { [T3Paths.WindowsPathPolicy]::AssertNoRedirect($current) }
        $current = [IO.Path]::GetDirectoryName($current)
    }
    return $full
}
function Assert-T3Stopped([string]$Root, [int]$BootstrapPid = 0) {
    if ($BootstrapPid) {
        $bootstrap = Get-Process -Id $BootstrapPid -ErrorAction Stop
        if (-not $bootstrap.Path.Equals((Join-Path $Root 'T3.exe'), [StringComparison]::OrdinalIgnoreCase)) { throw 'Invalid bootstrap process.' }
    }
    foreach ($process in Get-CimInstance Win32_Process) {
        if ($BootstrapPid -and $process.ProcessId -eq $BootstrapPid) { continue }
        if ($process.ExecutablePath -and [IO.Path]::GetDirectoryName($process.ExecutablePath) -eq $Root -and
            $process.Name -match '^(unins\d{3}\.exe|T3-\d+\.\d+\.\d+-windows-x64-Setup\.exe)$') { continue }
        if (($process.ExecutablePath -and $process.ExecutablePath.StartsWith($Root + '\', [StringComparison]::OrdinalIgnoreCase)) -or
            ($process.Name -eq 'node.exe' -and $process.CommandLine -and $process.CommandLine.IndexOf($Root + '\', [StringComparison]::OrdinalIgnoreCase) -ge 0)) {
            throw 'T3 is running. Exit it from the tray before installing, updating or uninstalling.'
        }
    }
}
function Stop-T3Installed([string]$Root, $State) {
    $current = Assert-T3Child $State.currentDirectory (Join-Path $Root 'versions')
    $exe = Join-Path $current 'T3.exe'
    if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { return }
    try { Assert-T3Stopped $Root; return } catch { }
    $signal = Start-Process -FilePath $exe -ArgumentList '--exit' -WorkingDirectory $current -WindowStyle Hidden -PassThru
    if (-not $signal.WaitForExit(10000) -or $signal.ExitCode -ne 0) { throw 'Could not request that T3 exit.' }
    $deadline = [DateTime]::UtcNow.AddSeconds(35)
    do {
        try { Assert-T3Stopped $Root; return } catch { if ([DateTime]::UtcNow -ge $deadline) { throw } }
        Start-Sleep -Milliseconds 350
    } while ($true)
}
function Set-T3Shortcut($Shell, [string]$Path, [string]$ProgramDirectory) {
    $shortcut = $Shell.CreateShortcut($Path)
    $shortcut.TargetPath = Join-Path $ProgramDirectory 'T3.exe'
    $shortcut.WorkingDirectory = $ProgramDirectory
    $shortcut.Save()
}
function Get-T3StreamSha256([IO.Stream]$Stream) {
    $algorithm = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($algorithm.ComputeHash($Stream)).Replace('-','').ToLowerInvariant() }
    finally { $algorithm.Dispose() }
}
function Get-T3FileSha256([string]$Path) {
    $stream = [IO.File]::OpenRead($Path)
    try { return Get-T3StreamSha256 $stream } finally { $stream.Dispose() }
}
function Assert-T3Tree([string]$Path, [string]$Parent) {
    $null = Assert-T3Child $Path $Parent
    foreach ($item in Get-ChildItem -LiteralPath $Path -Recurse -Force) {
        [T3Paths.WindowsPathPolicy]::AssertNoRedirect($item.FullName)
    }
}
function Read-T3Manifest([string]$Source, [scriptblock]$Progress) {
    $manifest = Get-Content -LiteralPath (Join-Path $Source 'release-manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($manifest.product -ne 'T3' -or $manifest.platform -ne 'win-x64' -or $manifest.version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid T3 release manifest.' }
    $files = @($manifest.files.PSObject.Properties)
    $index = 0
    foreach ($file in $files) {
        $index++
        if ($Progress -and ($index -eq 1 -or $index % 250 -eq 0 -or $index -eq $files.Count)) { & $Progress $index $files.Count $file.Name }
        $path = Assert-T3Child (Join-Path $Source $file.Name) $Source
        if (-not (Test-Path -LiteralPath $path -PathType Leaf) -or (Get-T3FileSha256 $path) -ne $file.Value) { throw "Release file is missing or damaged: $($file.Name)" }
    }
    return $manifest
}
function Copy-T3Payload([string]$Source, [string]$Destination, $Manifest, [scriptblock]$Progress) {
    $files = @($Manifest.files.PSObject.Properties)
    $index = 0
    foreach ($file in $files) {
        $index++
        if ($Progress -and ($index -eq 1 -or $index % 250 -eq 0 -or $index -eq $files.Count)) { & $Progress $index $files.Count $file.Name }
        $from = Assert-T3Child (Join-Path $Source $file.Name) $Source
        $to = Assert-T3Child (Join-Path $Destination $file.Name) $Destination
        $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($to))
        try { [IO.File]::Copy($from, $to, $false) }
        catch { throw "Cannot copy release file '$($file.Name)' to '$to': $($_.Exception.Message)" }
    }
    Copy-Item -LiteralPath (Join-Path $Source 'release-manifest.json') -Destination $Destination
}
function Write-T3Json([string]$Path, $Value) {
    $temporary = $Path + '.new'
    [IO.File]::WriteAllText($temporary, ($Value | ConvertTo-Json -Depth 8), [Text.UTF8Encoding]::new($false))
    if ([IO.File]::Exists($Path)) { [IO.File]::Replace($temporary, $Path, ($Path + '.previous')) }
    else { [IO.File]::Move($temporary, $Path) }
}
