@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "TSS_LAUNCHER=%~f0"
set "ERRORLEVEL="
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -Command ^
  "$encoding = [Console]::OutputEncoding; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false);" ^
  "$text = [IO.File]::ReadAllText($env:TSS_LAUNCHER, [Text.Encoding]::UTF8);" ^
  "$msg = ConvertFrom-StringData -StringData ($text -split '(?m)^:messages\r?$', 2)[1];" ^
  "if (-not [Console]::IsOutputRedirected) { [Console]::Title = $msg.Title };" ^
  "Write-Output '' $msg.Title '' $msg.Usage $msg.Rules '';" ^
  "$rc = 1;" ^
  "try {" ^
  "  $code = & ($env:SystemRoot + '\System32\OpenSSH\ssh.exe') -T -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=yes -o UpdateHostKeys=no -o ClearAllForwardings=yes tishuashua-server /usr/local/bin/tishuashua-admin invite-code 2>$null;" ^
  "  if ($LASTEXITCODE) { $rc = $LASTEXITCODE }" ^
  "  elseif ($code -is [string] -and $code -cmatch '^[A-Z0-9]{12}$') { $rc = 0 }" ^
  "} catch { $rc = 1 };" ^
  "if ($rc -eq 0) { Write-Output $code '' $msg.Privacy } else { Write-Output $msg.Failure };" ^
  "Write-Output '' $msg.Prompt; [Console]::OutputEncoding = $encoding; exit $rc"
set "result=%errorlevel%"
pause >nul
exit /b %result%

:messages
Title=题刷刷 · 生成邀请码  |  akun.uno
Usage=注册题刷刷账号时，须输入 12 位邀请码（大写字母或数字）。
Rules=每个邀请码 24 小时内有效，仅可使用一次。多个邀请码互不影响。
Privacy=请将此码私下发给一名受邀者，提醒对方在有效期内完成注册。
Failure=未能获取有效的邀请码。请检查网络和本机的 tishuashua-server 配置后再试。
Prompt=按任意键退出。
