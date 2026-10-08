@echo off
setlocal
set "QWEN_EXE=D:\Program Files\qwwork\QwenWorkCN\1.0.6-26091603\QwenWorkCN.exe"

if not exist "%QWEN_EXE%" (
  echo QwenWorkCN.exe not found:
  echo %QWEN_EXE%
  pause
  exit /b 1
)

start "QwenWorkCN" "%QWEN_EXE%" --remote-debugging-port=9226
echo QwenWorkCN started with CDP port 9226.
echo Keep this window open only if you need to read startup errors.
timeout /t 3 /nobreak >nul
curl.exe --fail --silent http://127.0.0.1:9226/json/version
if errorlevel 1 echo CDP is not ready yet; wait for the app window to finish loading.
endlocal
