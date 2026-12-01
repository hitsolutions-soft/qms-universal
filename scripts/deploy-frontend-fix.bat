@echo off
:: ==============================================================================
:: Hospital QMS - Deploy Frontend Fix to Installed Directory
:: ==============================================================================
echo ===================================================
echo Hospital QMS - Deploying Verified Frontend Fix
echo ===================================================

:: Ensure script is running with Administrative privileges
net session >nul 2>&1
if %errorlevel% neq 0 (
    echo [INFO] Requesting Administrator privileges...
    powershell -NoProfile -Command "Start-Process cmd.exe -ArgumentList '/c \"\"%~f0\"\"' -Verb RunAs"
    exit /b
)

echo [1/4] Stopping stale backend process on port 5000...
for /f "tokens=5" %%a in ('netstat -aon ^| findstr ":5000" ^| findstr "LISTENING"') do (
    echo Killing process PID %%a...
    taskkill /F /PID %%a >nul 2>&1
)

echo [2/4] Deploying verified frontend build to Program Files...
set "SRC=c:\Users\bader\Desktop\QMS Updated\frontend\build"
set "DST=C:\Program Files\Hospital-QMS\resources\app\frontend\build"

if not exist "%SRC%" (
    echo [ERROR] Source build directory not found at "%SRC%"
    pause
    exit /b 1
)

xcopy "%SRC%\*" "%DST%\" /E /Y /I /Q
if %errorlevel% neq 0 (
    echo [ERROR] Copy failed with code %errorlevel%
    pause
    exit /b 1
)
echo Verified build successfully copied to "%DST%".

echo [3/4] Removing temporary FRONTEND_BUILD_PATH override and preserving Program Files security...
powershell -NoProfile -Command "[Environment]::SetEnvironmentVariable('FRONTEND_BUILD_PATH', $null, 'User')"

echo [4/4] Clearing Electron renderer cache (preserving settings and credentials)...
set "APP_DATA=%APPDATA%\hospital-queue-management-system"
if exist "%APP_DATA%\Cache" rd /s /q "%APP_DATA%\Cache" >nul 2>&1
if exist "%APP_DATA%\Code Cache" rd /s /q "%APP_DATA%\Code Cache" >nul 2>&1
if exist "%APP_DATA%\GPUCache" rd /s /q "%APP_DATA%\GPUCache" >nul 2>&1
if exist "%APP_DATA%\DawnGraphiteCache" rd /s /q "%APP_DATA%\DawnGraphiteCache" >nul 2>&1
if exist "%APP_DATA%\DawnWebGPUCache" rd /s /q "%APP_DATA%\DawnWebGPUCache" >nul 2>&1

echo ===================================================
echo Deployment complete!
echo Launching installed Hospital-QMS...
echo ===================================================
start "" "C:\Program Files\Hospital-QMS\Hospital-QMS.exe"
timeout /t 3 >nul
exit /b 0
