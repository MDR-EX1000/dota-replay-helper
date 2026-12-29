@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
set "PYTHONUTF8=1"
python deploy_gcp.py --pull-only
if errorlevel 1 echo 未同步 GCE，使用本地数据预览。
python stats.py && python make_web.py --local-preview --output-dir "state\preview"
if errorlevel 1 (
  pause
  exit /b 1
)
start "" "state\preview\index.html"
