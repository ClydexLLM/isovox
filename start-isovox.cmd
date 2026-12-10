@echo off
rem ISOVOX launcher: game server (:8710, also serves the client for local play)
rem plus a serveo tunnel so the world is reachable at wss://isovox.serveousercontent.com.
rem Safe to re-run. For autostart, keep a copy in shell:startup.
cd /d %~dp0
netstat -ano | findstr ":8710" | findstr "LISTENING" >nul 2>&1
if errorlevel 1 (
  echo [isovox] starting server on :8710
  start "isovox-server" /min cmd /c "node server\server.mjs >> server.log 2>&1"
) else (
  echo [isovox] server already running on :8710
)
:tunnel
"C:\Program Files\Git\usr\bin\ssh.exe" -i "%~dp0keys\serveo_key" -p 443 -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="%~dp0keys\known_hosts" -o ServerAliveInterval=15 -o ServerAliveCountMax=4 -o ExitOnForwardFailure=yes -R isovox:80:127.0.0.1:8710 serveo.net
echo [isovox] tunnel exited; reconnecting in 5s
timeout /t 5 /nobreak >nul
goto tunnel
