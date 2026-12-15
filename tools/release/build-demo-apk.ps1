[CmdletBinding()]
param(
    [ValidatePattern('^\d+\.\d+\.\d+$')][string]$BaseVersion,
    [string]$JavaHome,
    [string]$AndroidSdk
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lifecycle.ps1')
. (Join-Path $PSScriptRoot 'version.ps1')
Add-Type -AssemblyName System.IO.Compression.FileSystem

function Test-FrozenAppAsset($Entry) {
    # Gradle generates the ART profile for each APK's own bytecode.
    return $Entry.Name -and $Entry.FullName.StartsWith('assets/') -and -not $Entry.FullName.StartsWith('assets/dexopt/')
}

function Get-AndroidAssetHashes([string]$Path) {
    $hashes = @{}
    $archive = [IO.Compression.ZipFile]::OpenRead($Path)
    try {
        foreach ($entry in $archive.Entries) {
            if (-not (Test-FrozenAppAsset $entry)) { continue }
            $stream = $entry.Open()
            try { $hashes[$entry.FullName] = Get-T3StreamSha256 $stream } finally { $stream.Dispose() }
        }
    } finally { $archive.Dispose() }
    return $hashes
}

$repo = Get-T3FullPath (Join-Path $PSScriptRoot '../..')
$root = Assert-T3Child (Join-Path $repo '.releases') $repo
$androidProject = Join-Path $repo 'spikes/001-android-webview-shell/android'
$configPath = Join-Path $repo 'release.json'
$formal = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
if (-not $BaseVersion) { $BaseVersion = $formal.version }
$baseDirectory = Assert-T3Child (Join-Path $root $BaseVersion) $root
if (Test-Path -LiteralPath (Join-Path $baseDirectory 'RELEASE-FAILED.txt')) { throw 'The chosen formal base release failed verification.' }
$base = Get-Content -LiteralPath (Join-Path $baseDirectory 'release.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$baseApk = Join-Path $baseDirectory ('T3-' + $BaseVersion + '.apk')
if ($base.product -ne 'T3' -or $base.version -ne $BaseVersion -or $base.androidApplicationId -ne $formal.androidApplicationId -or
    $base.androidSignerSha256 -ne $formal.androidSignerSha256 -or (Get-T3FileSha256 $baseApk) -cne $base.apkSha256) {
    throw 'The formal base APK does not match its release record.'
}

if (-not $JavaHome) { $JavaHome = $env:JAVA_HOME }
if (-not $JavaHome) {
    $jdk = Get-ChildItem 'C:/Program Files/Eclipse Adoptium' -Directory -ErrorAction SilentlyContinue |
        Where-Object Name -Like 'jdk-21*' | Select-Object -First 1
    if ($jdk) { $JavaHome = $jdk.FullName }
}
if (-not $AndroidSdk) { $AndroidSdk = $env:ANDROID_HOME }
if (-not $AndroidSdk) { $AndroidSdk = Join-Path $androidProject '../.android-sdk' }
if (-not $JavaHome -or -not (Test-Path -LiteralPath (Join-Path $JavaHome 'bin/java.exe'))) { throw 'Set -JavaHome to a JDK 21 directory.' }
$AndroidSdk = Get-T3FullPath $AndroidSdk
$tools = Join-Path $AndroidSdk 'build-tools/36.0.0'
$aapt = Join-Path $tools 'aapt.exe'
$aapt2 = Join-Path $tools 'aapt2.exe'
$apksigner = Join-Path $tools 'apksigner.bat'
foreach ($tool in @($aapt, $aapt2, $apksigner)) {
    if (-not (Test-Path -LiteralPath $tool)) { throw "Missing Android build tool: $tool" }
}

# Share Release's allocator and exclusive lock. Leave the root release.json alone.
$lock = [IO.File]::Open((Join-Path $root '.release.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
try {
    $next = (Get-T3ReleaseVersionPlan $configPath $root).Config
    $out = Assert-T3Child (Join-Path $root ($next.version + '-demo')) $root
    if (Test-Path -LiteralPath $out) { throw 'Demo release directory already exists.' }
    $null = New-Item -ItemType Directory -Path $out
    $assets = Assert-T3Child (Join-Path $out 'demo-assets') $out
    $demoId = $formal.androidApplicationId + '.demo'
    $record = @{
        product = 'T3 Demo'; channel = 'demo'; version = $next.version; androidVersionCode = $next.androidVersionCode
        androidApplicationId = $demoId; androidSignerSha256 = $formal.androidSignerSha256
        baseReleaseVersion = $BaseVersion; baseApkSha256 = $base.apkSha256; demoPairingPort = 8786
    }
    $recordPath = Join-Path $out 'release.json'
    Write-T3Json $recordPath $record
    $originalJava = $env:JAVA_HOME
    $originalSdk = $env:ANDROID_HOME
    $completed = $false
    try {
        $archive = [IO.Compression.ZipFile]::OpenRead($baseApk)
        try {
            foreach ($entry in $archive.Entries) {
                if (-not (Test-FrozenAppAsset $entry)) { continue }
                $relative = $entry.FullName.Substring('assets/'.Length)
                $file = Assert-T3Child (Join-Path $assets $relative) $assets
                $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($file))
                [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $file)
            }
        } finally { $archive.Dispose() }
        if (-not (Test-Path -LiteralPath (Join-Path $assets 'public/index.html'))) { throw 'The frozen base APK lacks its Web entry.' }
        $env:JAVA_HOME = $JavaHome
        $env:ANDROID_HOME = $AndroidSdk
        $arguments = @(':app:assembleDemo', '--console=plain', ('-Dorg.gradle.java.home=' + $JavaHome),
            ('-Pt3DemoAssets=' + $assets), ('-Pt3DemoVersion=' + $next.version), ('-Pt3DemoVersionCode=' + $next.androidVersionCode))
        Push-Location $androidProject
        try {
            & ./gradlew.bat @arguments
            if ($LASTEXITCODE -ne 0) { throw 'Demo APK build failed.' }
        } finally { Pop-Location }

        $apk = Join-Path $out ('T3-Demo-' + $next.version + '.apk')
        Copy-Item -LiteralPath (Join-Path $androidProject 'app/build/outputs/apk/demo/app-demo.apk') -Destination $apk
        $badging = & $aapt dump badging $apk
        $identity = "name='$([regex]::Escape($demoId))' versionCode='$($next.androidVersionCode)' versionName='$([regex]::Escape($next.version))'"
        if ($LASTEXITCODE -ne 0 -or ($badging -join [char]10) -notmatch $identity -or
            $badging -notcontains "application-label:'T3 Demo'" -or $badging -contains 'application-debuggable') {
            throw 'Demo APK identity, label or debuggable check failed.'
        }
        $signer = & $apksigner verify --print-certs $apk
        if ($LASTEXITCODE -ne 0 -or ($signer -join [char]10) -notmatch [regex]::Escape($formal.androidSignerSha256)) {
            throw 'Demo APK is missing the expected signature.'
        }
        $manifest = & $aapt dump xmltree $apk AndroidManifest.xml
        $manifestText = $manifest -join [char]10
        $expectedAuthorities = @(($demoId + '.fileprovider'), ($demoId + '.androidx-startup'))
        if ($LASTEXITCODE -ne 0 -or $manifestText -match 'sharedUserId' -or
            (@($manifest | Where-Object { $_ -match 'android:authorities' -and $_ -notmatch [regex]::Escape($demoId + '.') })).Count) {
            throw 'Demo APK shares an application user or provider with another package.'
        }
        foreach ($authority in $expectedAuthorities) {
            if ($manifestText -notmatch [regex]::Escape('"' + $authority + '"')) { throw "Missing provider: $authority" }
        }
        $resources = & $aapt2 dump resources $apk
        if ($LASTEXITCODE -ne 0 -or ($resources -join [char]10) -notmatch '(?m)integer/t3_demo_pairing_port\b[^\r\n]*\r?\n[^\r\n]*\b(?:8786|0x0*2252)\b') {
            throw 'Demo APK lacks its pairing-port restriction.'
        }
        $baseAssets = Get-AndroidAssetHashes $baseApk
        $demoAssets = Get-AndroidAssetHashes $apk
        if (-not $baseAssets.Count -or $demoAssets.Count -ne $baseAssets.Count) { throw 'Demo APK assets differ from the frozen formal base.' }
        foreach ($name in $baseAssets.Keys) {
            if ($baseAssets[$name] -cne $demoAssets[$name]) { throw "Demo asset differs from the frozen formal base: $name" }
        }
        $record.apkSha256 = Get-T3FileSha256 $apk
        $record.verifiedFrozenAssets = $demoAssets.Count
        Write-T3Json $recordPath $record
        Set-Content -LiteralPath (Join-Path $out 'SHA256SUMS.txt') -Value ($record.apkSha256 + '  ' + [IO.Path]::GetFileName($apk)) -Encoding ASCII
        $completed = $true
        [pscustomobject]@{ Apk = $apk; ApplicationId = $demoId; Version = $next.version; VersionCode = $next.androidVersionCode;
            FrozenAssets = $demoAssets.Count; Sha256 = $record.apkSha256 }
    } finally {
        $env:JAVA_HOME = $originalJava
        $env:ANDROID_HOME = $originalSdk
        if (Test-Path -LiteralPath $assets) {
            Assert-T3Tree $assets $out
            Remove-Item -LiteralPath $assets -Recurse -Force
        }
        if (-not $completed) { Set-Content -LiteralPath (Join-Path $out 'RELEASE-FAILED.txt') -Value 'Demo APK build or validation failed. Do not install or distribute.' -Encoding ASCII }
    }
} finally { $lock.Dispose() }
