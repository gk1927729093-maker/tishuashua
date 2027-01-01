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
  "  $code = & ($env:SystemRoot + '\System32\OpenSSH\ssh.exe') -T -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=yes -o UpdateHostKeys=no -o ClearAllForwardings=yes tishuashua-server /usr/local/bin/tishuashua-admin pair-code 2>$null;" ^
  "  if ($LASTEXITCODE) { $rc = $LASTEXITCODE }" ^
  "  elseif ($code -is [string] -and $code -cmatch '^[0-9]{10}$') { $rc = 0 }" ^
  "} catch { $rc = 1 };" ^
  "if ($rc -eq 0) { Write-Output $code '' $msg.Privacy } else { Write-Output $msg.Failure };" ^
  "Write-Output '' $msg.Prompt; [Console]::OutputEncoding = $encoding; exit $rc"
set "result=%errorlevel%"
pause >nul
exit /b %result%

:messages
Title=题刷刷 · 设备配对（仅限机主）  |  akun.uno
Usage=在「我的」中打开「云题库」，展开「使用设备配对码」，输入下方 10 位数字配对码。
Rules=配对码 10 分钟内有效，仅可使用一次。重新生成会使上一个配对码失效。
Privacy=请勿转发配对码或公开截图。配对完成后，请关闭本窗口。
Failure=未能获取有效的配对码。请检查网络和本机的 tishuashua-server 配置后再试。
Prompt=按任意键退出。
