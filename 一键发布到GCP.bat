@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
set "PYTHONUTF8=1"
python -u deploy_gcp.py %*
set "rc=%errorlevel%"
if not "%rc%"=="0" echo 发布失败，请检查上面的错误信息。
if not defined DOTA_NO_PAUSE pause
exit /b %rc%
