function Resolve-T3InnoCompiler([string]$Explicit) {
    if ($Explicit) {
        if (Test-Path -LiteralPath $Explicit -PathType Leaf) { return (Get-T3FullPath $Explicit) }
        throw 'Inno Setup compiler not found at the requested path.'
    }
    $command = Get-Command ISCC.exe -ErrorAction SilentlyContinue
    if ($command) { return $command.Source }
    foreach ($candidate in @(
        (Join-Path $env:LOCALAPPDATA 'T3-build-tools/InnoSetup7/ISCC.exe'),
        (Join-Path $env:LOCALAPPDATA 'Programs/Inno Setup 7/ISCC.exe'),
        (Join-Path $env:ProgramFiles 'Inno Setup 7/ISCC.exe'),
        (Join-Path ($env:ProgramFiles + ' (x86)') 'Inno Setup 7/ISCC.exe'),
        (Join-Path ($env:ProgramFiles + ' (x86)') 'Inno Setup 6/ISCC.exe')
    )) {
        if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
    }
    throw 'Install Inno Setup or pass -InnoCompiler with the path to ISCC.exe.'
}

function New-T3WindowsPatch([string]$ReleaseRoot, [string]$Output, [string]$Desktop, [string]$Version, $Files, [string]$PatchBaseVersion) {
    $bases = foreach ($directory in Get-ChildItem -LiteralPath $ReleaseRoot -Directory) {
        if ($directory.Name -notmatch '^\d+\.\d+\.\d+$' -or [version]$directory.Name -ge [version]$Version) { continue }
        if ($PatchBaseVersion -and $directory.Name -ne $PatchBaseVersion) { continue }
        if (Test-Path -LiteralPath (Join-Path $directory.FullName 'RELEASE-FAILED.txt')) { continue }
        if (-not (Test-Path -LiteralPath (Join-Path $directory.FullName ('T3-' + $directory.Name + '-windows-x64.zip')))) { continue }
        $manifest = Join-Path $directory.FullName 'TagTraceTrove/release-manifest.json'
        if (Test-Path -LiteralPath $manifest) { [pscustomobject]@{ Version = [version]$directory.Name; Manifest = $manifest } }
    }
    $base = $bases | Sort-Object Version -Descending | Select-Object -First 1
    if (-not $base) {
        if ($PatchBaseVersion) { throw 'Requested base Windows release is unavailable.' }
        return
    }
    $previous = Get-Content -LiteralPath $base.Manifest -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($previous.product -ne 'T3' -or $previous.platform -ne 'win-x64' -or $previous.version -ne $base.Version.ToString()) {
        throw 'Invalid Windows manifest in selected base release.'
    }
    $oldHashes = @{}
    foreach ($file in $previous.files.PSObject.Properties) { $oldHashes[$file.Name] = $file.Value }
    $patch = Join-Path $Output ('T3-' + $Version + '-windows-x64-from-' + $base.Version + '.zip')
    $archive = [IO.Compression.ZipFile]::Open($patch, [IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($name in $Files.Keys) {
            if ($oldHashes[$name] -ceq $Files[$name]) { continue }
            $null = [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, (Join-Path $Desktop $name), ('TagTraceTrove/' + $name))
        }
        $null = [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive,
            (Join-Path $Desktop 'release-manifest.json'), 'TagTraceTrove/release-manifest.json')
    } finally { $archive.Dispose() }
    return [pscustomobject]@{ Path = $patch; BaseVersion = $base.Version.ToString() }
}

function Get-T3UpdateAsset([string]$Path) {
    return @{
        name = [IO.Path]::GetFileName($Path)
        bytes = (Get-Item -LiteralPath $Path).Length
        sha256 = (Get-FileHash -LiteralPath $Path).Hash.ToLowerInvariant()
    }
}
