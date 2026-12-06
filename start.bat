@echo off
cd /d "%~dp0"
:loop
node server.js
echo Optimizer stopped, restarting in 10s (close this window to quit)...
timeout /t 10 /nobreak >nul
goto loop
