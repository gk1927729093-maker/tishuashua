# 从 Windows 构建发布客户端。将诊断信息中的本机目录改写成通用路径，避免分发用户名。
# 依赖与 Android 签名方式见项目 README.md。从 2.0 起只发布 Android 版。
[CmdletBinding()]
param(
    [ValidateSet('Android')][string]$Platform = 'Android',
    [string]$Destination,
    [string]$BuildRoot,
    [string]$BuildTools,
    [string]$PlatformJar
)
$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
$priorFlags = $env:CARGO_ENCODED_RUSTFLAGS
$priorTarget = $env:CARGO_TARGET_DIR
Push-Location -LiteralPath $project
try {
    $cargoRoot = if ($env:CARGO_HOME) { [IO.Path]::GetFullPath($env:CARGO_HOME) } else { Join-Path $HOME '.cargo' }
    if (!$env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR = Join-Path $project 'target' }
    $env:CARGO_TARGET_DIR = [IO.Path]::GetFullPath($env:CARGO_TARGET_DIR)
    $flags = @("--remap-path-prefix=$HOME=/build")
    if ($BuildRoot) { $flags += "--remap-path-prefix=$([IO.Path]::GetFullPath($BuildRoot))=/work" }
    $flags += @("--remap-path-prefix=$cargoRoot=/cargo","--remap-path-prefix=$project=/app")
    if ($priorFlags) { $flags += $priorFlags.Split([char]31) }
    elseif ($env:RUSTFLAGS) { $flags += $env:RUSTFLAGS.Trim() -split '\s+' }

    $flags += @('-C','link-arg=--target=aarch64-linux-android24','-C','link-arg=-Wl,-z,max-page-size=16384')
    $env:CARGO_ENCODED_RUSTFLAGS = $flags -join [char]31
    $params = @{}
    if ($BuildTools) { $params.BuildTools = $BuildTools }
    if ($PlatformJar) { $params.Platform = $PlatformJar }
    if ($Destination) { $params.Destination = $Destination }
    & "$project\android\build_windows.ps1" @params
} finally {
    $env:CARGO_ENCODED_RUSTFLAGS = $priorFlags
    $env:CARGO_TARGET_DIR = $priorTarget
    Pop-Location
}
