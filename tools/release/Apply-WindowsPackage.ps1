[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Package,
    [Parameter(Mandatory)][string]$InstallRoot,
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$Sha256,
    [Parameter(Mandatory)][ValidatePattern('^\d+\.\d+\.\d+$')][string]$Version,
    [ValidatePattern('^\d+\.\d+\.\d+$')][string]$BaseVersion,
    [switch]$StopRunning,
    [switch]$Start,
    [switch]$NoShortcut,
    [switch]$StartMenu,
    [switch]$ExistingShortcutsOnly,
    [switch]$RemovePackage,
    [switch]$NoBrowser,
    [string]$LogPath,
    [switch]$Background,
    [string]$ResultPath
)
$ErrorActionPreference = 'Stop'
if ($ResultPath -and ((Split-Path -Leaf $ResultPath) -notmatch '^result-[a-f0-9]{16}\.json$' -or
    [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($ResultPath)) -ne [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($Package)))) {
    throw 'Invalid update result path.'
}
if ($Background) {
    if (-not $ResultPath) { throw 'A background update requires a result path.' }
    # Start-Process starts a hidden, independent Windows process that survives
    # the tray and local Node server exiting during maintenance.
    $arguments = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $PSCommandPath + '"'))
    foreach ($name in $PSBoundParameters.Keys) {
        if ($name -eq 'Background') { continue }
        $value = $PSBoundParameters[$name]
        if ($value -is [switch]) {
            if ($value.IsPresent) { $arguments += '-' + $name }
        } else {
            if ($value -match '["\r\n]') { throw 'Invalid background update argument.' }
            $arguments += @('-' + $name, ('"' + $value + '"'))
        }
    }
    Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList $arguments -WindowStyle Hidden
    return
}
try {
if ($LogPath) { Start-Transcript -LiteralPath $LogPath -Force | Out-Null }
. (Join-Path $PSScriptRoot 'lifecycle.ps1')
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

function Assert-PayloadName([string]$Name) {
    $parts = $Name.Split('/')
    if ($Name.Length -gt 145 -or @($parts | Where-Object {
        -not $_ -or $_ -match '[\\:<>|?*"\x00-\x1f]|[ .]$|^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)'
    }).Count) { throw "Invalid Windows package path: $Name" }
}

function Get-UpdateState([string]$Root) {
    $marker = Assert-T3Child (Join-Path $Root 'installation.json') $Root
    if (-not (Test-Path -LiteralPath $marker)) { return $null }
    $state = Get-Content -LiteralPath $marker -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($state.product -ne 'T3' -or $state.version -notmatch '^\d+\.\d+\.\d+$' -or
        (Get-T3FullPath $state.dataDirectory) -ne (Join-Path $Root 'data')) { throw 'Invalid T3 installation record.' }
    return $state
}

function Write-PreparedPackage($Archive, [string]$Stage, [string]$BaseDirectory) {
    $entries = @{}
    $expandedBytes = 0L
    foreach ($entry in $Archive.Entries) {
        $entryName = $entry.FullName.Replace('\','/')
        if ($entryName.EndsWith('/')) { continue }
        if ($entryName -cnotmatch '^TagTraceTrove/(.+)$') { throw 'Invalid Windows package layout.' }
        $name = $Matches[1]
        Assert-PayloadName $name
        if ($entries.ContainsKey($name)) { throw "Duplicate package entry: $name" }
        $entries[$name] = $entry
        $expandedBytes += $entry.Length
        if ($expandedBytes -gt 12GB -or $entries.Count -gt 30000) { throw 'Windows package exceeds extraction limits.' }
    }
    $marker = $entries['release-manifest.json']
    if (-not $marker -or $marker.Length -gt 8MB) { throw 'Missing or invalid release manifest.' }
    $manifestPath = Join-Path $Stage 'release-manifest.json'
    [IO.Compression.ZipFileExtensions]::ExtractToFile($marker, $manifestPath)
    $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($manifest.product -ne 'T3' -or $manifest.platform -ne 'win-x64' -or $manifest.version -cne $Version -or -not $manifest.files) {
        throw 'The package does not match the expected T3 version.'
    }
    $entries.Remove('release-manifest.json')
    foreach ($file in $manifest.files.PSObject.Properties) {
        $name = $file.Name
        Assert-PayloadName $name
        if ($name -in @('installed.json', 'installation.json', 'release-manifest.json') -or $name -match '^(data|versions|backups)/' -or $file.Value -notmatch '^[a-f0-9]{64}$') {
            throw "Unexpected managed path or hash in package: $name"
        }
        $destination = Assert-T3Child (Join-Path $Stage $name) $Stage
        if ($destination.Length -gt 259 -or [IO.Path]::GetDirectoryName($destination).Length -gt 247) { throw 'The installation path is too long. Choose a shorter directory.' }
        $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($destination))
        if ($entries.ContainsKey($name)) {
            [IO.Compression.ZipFileExtensions]::ExtractToFile($entries[$name], $destination)
            $entries.Remove($name)
        } elseif ($BaseDirectory) {
            $baseFile = Assert-T3Child (Join-Path $BaseDirectory $name) $BaseDirectory
            if (-not [IO.File]::Exists($baseFile)) { throw "The small update needs an existing file: $name. Use the full ZIP." }
            [IO.File]::Copy($baseFile, $destination, $false)
        } else { throw "The full package is missing $name." }
    }
    if ($entries.Count) { throw 'The Windows package contains files absent from the release manifest.' }
}

$root = Get-T3FullPath $InstallRoot
if ($root -notmatch '^[a-zA-Z]:\\.+') { throw 'Choose a local installation directory.' }
for ($ancestor = $root; $ancestor -and $ancestor.Length -gt 3; $ancestor = Split-Path -Parent $ancestor) {
    if (Test-Path -LiteralPath $ancestor) { [T3Paths.WindowsPathPolicy]::AssertNoRedirect($ancestor) }
}
$state = Get-UpdateState $root
if ($state -and [version]$Version -lt [version]$state.version) { throw 'Downgrade refused.' }
if ($BaseVersion -and (-not $state -or $state.version -cne $BaseVersion -or -not $state.currentDirectory)) {
    throw 'The small update does not match the installed version. Use the full ZIP.'
}
if (-not $state -and (Test-Path -LiteralPath $root) -and @(Get-ChildItem -LiteralPath $root -Force).Count) {
    throw 'Choose an empty directory or an existing T3 installation.'
}
$base = if ($BaseVersion) { Assert-T3Child $state.currentDirectory (Join-Path $root 'versions') } else { '' }
$stage = Assert-T3Child (Join-Path $root ('versions/.staging-' + [guid]::NewGuid().ToString('N').Substring(0,12))) $root
$createdRoot = -not (Test-Path -LiteralPath $root)
$versions = Split-Path $stage -Parent
$createdVersions = -not (Test-Path -LiteralPath $versions)
$archive = $null
$stream = $null
$started = $false
try {
    $stream = [IO.File]::OpenRead((Get-T3FullPath $Package))
    if ((Get-T3StreamSha256 $stream) -cne $Sha256) { throw 'Windows package checksum mismatch.' }
    $stream.Position = 0
    $archive = [IO.Compression.ZipArchive]::new($stream, [IO.Compression.ZipArchiveMode]::Read, $true)
    $null = New-Item -ItemType Directory -Path $stage -Force
    Write-PreparedPackage $archive $stage $base
    $archive.Dispose()
    $archive = $null
    $stream.Dispose()
    $stream = $null
    & (Join-Path $PSScriptRoot 'Install.ps1') -InstallRoot $root -PreparedDirectory $stage -ExpectedBaseVersion $BaseVersion -Start:$Start -StopRunning:$StopRunning -NoShortcut:$NoShortcut -StartMenu:$StartMenu -ExistingShortcutsOnly:$ExistingShortcutsOnly -NoBrowser:$NoBrowser
    $started = $true
} catch {
    if ($Start -and $StopRunning -and $state -and $state.currentDirectory) {
        $active = Get-UpdateState $root
        if ($active -and $active.version -eq $state.version) {
            try {
                Assert-T3Stopped $root
                $oldDirectory = Assert-T3Child $state.currentDirectory $versions
                Start-Process -FilePath (Join-Path $oldDirectory 'T3.exe') -WorkingDirectory $oldDirectory -WindowStyle Hidden
            } catch { Write-Warning ('T3 could not be restarted automatically: ' + $_.Exception.Message) }
        }
    }
    throw
} finally {
    if ($archive) { $archive.Dispose() }
    if ($stream) { $stream.Dispose() }
    if (Test-Path -LiteralPath $stage) {
        Assert-T3Tree $stage $root
        Remove-Item -LiteralPath $stage -Recurse -Force
    }
    if ($createdVersions -and [IO.Directory]::Exists($versions) -and -not @(Get-ChildItem -LiteralPath $versions -Force).Count) { [IO.Directory]::Delete($versions) }
    if ($createdRoot -and [IO.Directory]::Exists($root) -and -not @(Get-ChildItem -LiteralPath $root -Force).Count) { [IO.Directory]::Delete($root) }
    if ($RemovePackage -and $started) { Remove-Item -LiteralPath $Package -Force }
}
if ($ResultPath) { Write-T3Json $ResultPath @{ installed = $true } }
} catch {
    if ($ResultPath) {
        [IO.File]::WriteAllText($ResultPath, '{"installed":false}', [Text.UTF8Encoding]::new($false))
    }
    throw
}
