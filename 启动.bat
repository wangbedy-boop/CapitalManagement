@echo off
chcp 65001 >nul
cd /d "%~dp0app"
echo ============================================================
echo   Finance Accounting System is starting ...
echo   After startup, open in browser:  http://127.0.0.1:8787
echo   Stop server:  press Ctrl+C  (or close this window)
echo ============================================================
echo.
node server\index.js
pause
