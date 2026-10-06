$ErrorActionPreference = "Stop"

$python = Get-Command py -ErrorAction SilentlyContinue
if (-not $python) { throw "未找到 Python Launcher（py）。请安装 Python 3.13。" }

if (-not (Test-Path .venv)) {
    py -3.13 -m venv .venv
}

& .\.venv\Scripts\python.exe -m pip install --upgrade pip
& .\.venv\Scripts\python.exe -m pip install -r requirements-dev.txt
Write-Host "环境已准备：.venv\Scripts\python.exe"
Write-Host "运行：.\.venv\Scripts\python.exe src\llprobe-qwen-bridge.py --probe"
Write-Host '运行：.\.venv\Scripts\python.exe src\llprobe-wb-bridge.py --test "你好"'
