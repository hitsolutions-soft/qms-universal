@echo off
setlocal EnableExtensions
title HitzQMS - Open Main Server Firewall (TCP 5000)
color 0A

REM Run this on the MAIN SERVER PC (the one with PostgreSQL / 192.168.1.10)
REM Right-click -> Run as administrator

net session >nul 2>&1
if errorlevel 1 (
  echo Administrator required. Requesting UAC...
  powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  pause
  exit /b 1
)

echo.
echo  Opening Windows Firewall for HitzQMS LAN clients...
echo  - Inbound TCP 5000  (HTTP API)
echo  - Inbound UDP 41234 (LAN discovery)
echo.

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$names=@('HitzQMS Allow HTTP 5000 LAN','HitzQMS Allow Discovery 41234 LAN'); foreach($n in $names){ Get-NetFirewallRule -DisplayName $n -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue }; New-NetFirewallRule -DisplayName 'HitzQMS Allow HTTP 5000 LAN' -Direction Inbound -Action Allow -Protocol TCP -LocalPort 5000 -Profile Any -RemoteAddress LocalSubnet | Out-Null; New-NetFirewallRule -DisplayName 'HitzQMS Allow Discovery 41234 LAN' -Direction Inbound -Action Allow -Protocol UDP -LocalPort 41234 -Profile Any -RemoteAddress LocalSubnet | Out-Null; Write-Host 'Firewall rules created.'; Get-NetConnectionProfile | Format-Table Name,InterfaceAlias,NetworkCategory -AutoSize; ipconfig | Select-String 'IPv4'"

echo.
echo  Done. Keep HitzQMS running on this Main Server.
echo  On the CLIENT PC, re-run HITZQMS_CLIENT_CONNECT_v2.bat
echo  and enter this PC IPv4 + port 5000.
echo.
pause
