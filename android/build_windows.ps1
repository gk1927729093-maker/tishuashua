# 使用 PowerShell 7、Python 3、Rust 的 Android 目标、JDK、SDK 34 和 NDK 构建。
# 由 TSS_KEYSTORE 或 -KeyStore 指定本地签名文件，口令只从 TSS_SIGN_PASS 读取。
param(
    [string]$BuildTools = "$env:ANDROID_HOME\build-tools\34.0.0",
    [string]$Platform = "$env:ANDROID_HOME\platforms\android-34\android.jar",
    [string]$Ndk = $env:ANDROID_NDK_HOME,
    [string]$KeyStore = $env:TSS_KEYSTORE,
    [string]$NativeBinary = '',
    [string]$Destination = '',
    [switch]$KeepBuild
)
$ErrorActionPreference = 'Stop'
if (!$KeyStore) { $KeyStore = Join-Path $PSScriptRoot 'tishuashua.keystore' }
if (!$env:TSS_SIGN_PASS) { throw '请通过环境变量设置本地签名口令 TSS_SIGN_PASS。' }
$project = Split-Path -Parent $PSScriptRoot
$version = '3.6.0'
$versionCode = 27
if (!$Destination) { $Destination = Join-Path $project "dist\题刷刷-v$version.apk" }
$java = if ($env:JAVA_HOME) { "$env:JAVA_HOME\bin\java.exe" } else { 'java.exe' }
$javac = if ($env:JAVA_HOME) { "$env:JAVA_HOME\bin\javac.exe" } else { 'javac.exe' }
$aapt = Join-Path $BuildTools 'aapt2.exe'
$align = Join-Path $BuildTools 'zipalign.exe'
$signer = Join-Path $BuildTools 'lib\apksigner.jar'
$d8 = Join-Path $BuildTools 'lib\d8.jar'
foreach ($file in $Platform, $KeyStore, $aapt, $align, $signer, $d8) {
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "未找到 $file" }
}
function Assert-Step([string]$Name) {
    if ($LASTEXITCODE -ne 0) { throw "$Name 失败，退出码 $LASTEXITCODE" }
}
$temp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$tag = 'tishuashua-' + [guid]::NewGuid().ToString('N')
$build = Join-Path $temp $tag
New-Item -ItemType Directory -Path $build | Out-Null
try {
    if (!$NativeBinary) {
        $tc = Join-Path $Ndk 'toolchains\llvm\prebuilt\windows-x86_64\bin'
        $env:CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER = Join-Path $tc 'clang.exe'
        $env:CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS = '-C link-arg=--target=aarch64-linux-android24 -C link-arg=-Wl,-z,max-page-size=16384'
        $env:CC_aarch64_linux_android = Join-Path $tc 'aarch64-linux-android24-clang.cmd'
        $env:AR_aarch64_linux_android = Join-Path $tc 'llvm-ar.exe'
        $env:RANLIB_aarch64_linux_android = Join-Path $tc 'llvm-ranlib.exe'
        if (!$env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR = Join-Path $project 'target' }
        & cargo build --manifest-path "$project\Cargo.toml" --locked --release --target aarch64-linux-android
        Assert-Step 'Rust 编译'
        $NativeBinary = Join-Path $env:CARGO_TARGET_DIR 'aarch64-linux-android\release\tishuashua'
    }
    foreach ($dir in 'gen','classes','dex') {
        New-Item -Path (Join-Path $build $dir) -ItemType Directory | Out-Null
    }
    Copy-Item -LiteralPath "$PSScriptRoot\res","$PSScriptRoot\src","$PSScriptRoot\AndroidManifest.xml" -Destination $build -Recurse
    & $aapt compile --dir "$build\res" -o "$build\res.zip"
    Assert-Step '资源编译'
    & $aapt link -o "$build\base.apk" -I $Platform --manifest "$build\AndroidManifest.xml" -R "$build\res.zip" --java "$build\gen" --auto-add-overlay --min-sdk-version 24 --target-sdk-version 34 --version-code $versionCode --version-name $version
    Assert-Step '资源链接'
    $sources = Get-ChildItem -LiteralPath "$build\src","$build\gen" -Recurse -File -Filter '*.java' | Select-Object -ExpandProperty FullName
    & $javac --release 8 -parameters -Xlint:-options '-J-Duser.language=en' -encoding UTF-8 -classpath $Platform -d "$build\classes" @sources
    Assert-Step 'Java 编译'
    $classes = Get-ChildItem -LiteralPath "$build\classes" -Recurse -File -Filter '*.class' | Select-Object -ExpandProperty FullName
    & $java -cp $d8 com.android.tools.r8.D8 --release --lib $Platform --min-api 24 --output "$build\dex" @classes
    Assert-Step 'DEX 编译'

    # 要求每个静态文件都已编入 Rust，防止误打包旧界面。
    @'
import sys, zipfile
from pathlib import Path
build, native, web = map(Path, sys.argv[1:])
binary = native.read_bytes()
for f in web.iterdir():
    if f.suffix in ('.html','.css','.js','.webp','.svg') and f.read_bytes() not in binary:
        raise SystemExit('Stale or omitted resource: ' + f.name)
with zipfile.ZipFile(build/'base.apk') as src, zipfile.ZipFile(build/'unsigned.apk', 'w') as dst:
    for info in src.infolist():
        dst.writestr(info, src.read(info.filename))
    dst.write(build/'dex'/'classes.dex', 'classes.dex', zipfile.ZIP_DEFLATED)
    dst.write(native, 'lib/arm64-v8a/libtishuashua.so', zipfile.ZIP_DEFLATED)
'@ | python -X utf8 - $build $NativeBinary "$project\static"
    Assert-Step '资源核对与打包'
    & $align -f -p 4 "$build\unsigned.apk" "$build\aligned.apk"
    Assert-Step '安装包对齐'
    & $java -jar $signer sign --ks $KeyStore --ks-pass env:TSS_SIGN_PASS --key-pass env:TSS_SIGN_PASS --v1-signing-enabled true --v2-signing-enabled true --v3-signing-enabled true --v4-signing-enabled false --out "$build\signed.apk" "$build\aligned.apk"
    Assert-Step '签名'
    & $java -jar $signer verify --verbose "$build\signed.apk"
    Assert-Step '签名核验'
    & $align -c -p 4 "$build\signed.apk"
    Assert-Step '对齐核验'
    New-Item -ItemType Directory -Force -Path (Split-Path $Destination -Parent) | Out-Null
    Copy-Item -LiteralPath "$build\signed.apk" -Destination $Destination -Force
    Write-Output "已生成 $Destination"
} finally {
    $actual = (Resolve-Path -LiteralPath $build).Path
    if ($KeepBuild) { Write-Output "中间文件位于 $actual" }
    elseif ($actual -eq [IO.Path]::GetFullPath((Join-Path $temp $tag)) -and
        [IO.Path]::GetFileName($actual) -match '^tishuashua-[0-9a-f]{32}$' -and
        !((Get-Item -LiteralPath $actual).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        Remove-Item -LiteralPath $actual -Recurse -Force
    }
}
