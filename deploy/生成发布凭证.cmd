@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "TSS_SCRIPT=%~dp0web_publish_sign.py"
set "TSS_LAUNCHER=%~f0"
set "TSS_SHOW_HELP="
if /i "%~1"=="--help" set "TSS_SHOW_HELP=1"
set "ERRORLEVEL="
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -Command ^
  "$enc = [Console]::OutputEncoding; $rc = 1;" ^
  "try {" ^
  "  [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false);" ^
  "  $text = [IO.File]::ReadAllText($env:TSS_LAUNCHER, [Text.Encoding]::UTF8);" ^
  "  $msg = ConvertFrom-StringData -StringData ($text -split '(?m)^:messages\r?$', 2)[1];" ^
  "  Set-Location -LiteralPath ($env:SystemRoot + '\System32');" ^
  "  if (-not (Test-Path -LiteralPath $env:TSS_SCRIPT -PathType Leaf)) { throw $msg.Missing };" ^
  "  foreach ($name in 'python.exe','py.exe') {" ^
  "    $exe = Get-Command $name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1;" ^
  "    if (-not $exe) { continue };" ^
  "    $opts = @('-I','-B','-X','utf8'); if ($name -eq 'py.exe') { $opts = @('-3') + $opts };" ^
  "    & $exe.Source @opts -c 'import sys, tkinter; sys.exit(sys.version_info < (3, 10))' 2>$null;" ^
  "    if ($LASTEXITCODE -eq 0) { $ready = $true; break }" ^
  "  };" ^
  "  if (-not $ready) { throw $msg.Python };" ^
  "  if ($env:TSS_SHOW_HELP) { & $exe.Source @opts $env:TSS_SCRIPT --help }" ^
  "  else { Write-Output $msg.Hint; & $exe.Source @opts $env:TSS_SCRIPT };" ^
  "  $rc = $LASTEXITCODE" ^
  "} catch { Write-Output $_.Exception.Message } finally { [Console]::OutputEncoding = $enc }; exit $rc"
set "result=%errorlevel%"
if not "%result%"=="0" if not defined TSS_SHOW_HELP pause
exit /b %result%

:messages
Missing=请将此入口和 web_publish_sign.py、release.py 保存在同一个目录。
Python=请安装带有 tkinter 的 Python 3.10 或更新版，在终端确认 python 或 py 可用。
Hint=请在弹出的窗口中选择已签名的题刷刷 Android 安装包（APK）。凭证只在本机生成，私钥无需上传。
