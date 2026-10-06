@echo off
taskkill /IM Doubao.exe /F >nul 2>&1
timeout /t 3 /nobreak >nul
"D:\Program Files\doubao\app\Doubao.exe" --remote-debugging-port=9227

