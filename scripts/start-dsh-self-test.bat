@echo off
setlocal
rem 历史 CLI 人工验收入口；当前桌面插件的启动与验收请参考 packages/dsh/README.md。
chcp 65001 >nul

rem DSH 安装目录可通过环境变量覆盖。
set "PROJECT_DIR=%~dp0.."
if exist "C:\Users\%USERNAME%\agent_bridge-dsh-run" set "PROJECT_DIR=C:\Users\%USERNAME%\agent_bridge-dsh-run"
if "%DSH_INSTALL_DIR%"=="" set "DSH_INSTALL_DIR=D:\Programs\DeepSeek Harness"
set "DSH_HOME=%USERPROFILE%\.dsh"
set "DSH_CMD=%DSH_INSTALL_DIR%\resources\runtime\cli\bin\dsh.cmd"
set "TASK=%~1"
if "%TASK%"=="" set "TASK=请回复：DSH 通信测试成功。"

echo [1/3] 启动 DeepSeek Harness...
if not exist "%DSH_CMD%" (
  echo 未找到：%DSH_CMD%
  goto :error
)
start "DeepSeek Harness" "%DSH_INSTALL_DIR%\DeepSeek Harness.exe"
timeout /t 10 /nobreak >nul

echo [2/3] 检查 DSH 进程...
powershell -NoProfile -Command "$p=Get-Process -ErrorAction SilentlyContinue | Where-Object {$_.Path -eq '%DSH_INSTALL_DIR%\DeepSeek Harness.exe'}; if (-not $p) { Write-Error '未找到 DeepSeek Harness 进程'; exit 1 }; $p | Select-Object ProcessName,Id,Path"
if errorlevel 1 goto :error

echo [3/3] 发送测试消息：%TASK%
pushd "%PROJECT_DIR%"
if not exist "node_modules\.bin\tsc.cmd" call npm install
call npm run self-test -- "%TASK%"
set "CODE=%ERRORLEVEL%"
popd
if not "%CODE%"=="0" goto :error
echo.
echo DSH 已返回消息。
pause
exit /b 0

:error
echo.
echo DSH 通信失败，请保留窗口中的错误信息。
pause
exit /b 1
