@echo off
chcp 65001 >nul
setlocal

REM 可选 CDP 模式启动脚本（仅在不想安装 Chrome 扩展时使用）。
REM Chrome 136+ 禁止默认 User Data 目录开启远程调试端口，因此本脚本使用独立配置目录，
REM 不影响你正在使用的日常 Chrome；首次打开请登录一次 Google Gemini 账号即可长期记住。

set "CHROME_EXE="
if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" set "CHROME_EXE=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if "%CHROME_EXE%"=="" if exist "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe" set "CHROME_EXE=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
if "%CHROME_EXE%"=="" if exist "%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe" set "CHROME_EXE=%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe"

if "%CHROME_EXE%"=="" (
  echo [ERROR] 未找到 Chrome 可执行文件，请检查 Chrome 安装路径。
  pause
  exit /b 1
)

set "PROFILE_DIR=%LOCALAPPDATA%\QQAgent-Gemini-Chrome-Profile"
set "CDP_PORT=9225"

echo 正在启动独立 CDP 调试 Chrome（端口 %CDP_PORT%）...
echo 配置目录：%PROFILE_DIR%
start "" "%CHROME_EXE%" --remote-debugging-port=%CDP_PORT% --user-data-dir="%PROFILE_DIR%" --no-first-run "https://gemini.google.com/app"
echo 已拉起 Chrome。如首次使用，请在弹出窗口中登录 Google 账号。
endlocal
