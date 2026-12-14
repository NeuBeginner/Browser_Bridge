@echo off
setlocal
title Browser_Bridge - Proxy Bridge Only

set "PROJECT_DIR=%~dp0"
if "%PROJECT_DIR:~-1%"=="\" set "PROJECT_DIR=%PROJECT_DIR:~0,-1%"

if not exist "%PROJECT_DIR%\start_bridge.ps1" (
    set "PROJECT_DIR=D:\AI\Browser_Bridge"
)

if not exist "%PROJECT_DIR%\start_bridge.ps1" (
    echo [ERROR] start_bridge.ps1 not found in "%PROJECT_DIR%".
    pause
    exit /b 1
)

echo Starting Browser_Bridge Proxy from "%PROJECT_DIR%"...
pushd "%PROJECT_DIR%"
powershell -NoProfile -ExecutionPolicy Bypass -File "%PROJECT_DIR%\start_bridge.ps1" %*
set "EXIT_CODE=%ERRORLEVEL%"
popd

if not "%EXIT_CODE%"=="0" (
    echo.
    echo [ERROR] Browser_Bridge Proxy exited with code %EXIT_CODE%.
    pause
    exit /b %EXIT_CODE%
)

endlocal
