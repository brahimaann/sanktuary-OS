@echo off
rem Started by the "Sanktuary OS server" scheduled task. Logs go to data\server.log.
rem If the server stops by itself, note how (its exit code) and start it again within seconds, so members see a
rem short blip instead of a minute of 502s until the watcher notices. Deploys stop this whole task first.
cd /d "%~dp0.."
:run
node --env-file=.env server\index.mjs >> data\server.log 2>&1
echo %date% %time% server stopped with exit code %errorlevel%, starting it again >> data\server.log
rem (ping waits ~3 s; "timeout" refuses to run without a console window)
ping -n 4 127.0.0.1 >nul
goto run
