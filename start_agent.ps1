param(
    [int]$UiPort = 8765,
    [int]$ProxyPort = 8888,
    [string]$ModalProfile = "",
    [switch]$SkipBridge,
    [switch]$NoBrowser
)

$ErrorActionPreference = "Stop"
$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $RootDir

$LogsDir = Join-Path $RootDir "logs"
New-Item -ItemType Directory -Force -Path $LogsDir | Out-Null

$bridgeOutLog = Join-Path $LogsDir "agent_bridge.out.log"
$bridgeErrLog = Join-Path $LogsDir "agent_bridge.err.log"
$uiOutLog = Join-Path $LogsDir "agent_ui.out.log"
$uiErrLog = Join-Path $LogsDir "agent_ui.err.log"

# Подбор интерпретатора Python (приоритет у локального venv)
$PythonExe = @(
    (Join-Path $RootDir ".venv\Scripts\python.exe"),
    (Join-Path $RootDir "agent_ui\.venv\Scripts\python.exe")
) | Where-Object { Test-Path $_ } | Select-Object -First 1

if (-not $PythonExe) {
    $PythonExe = "python"
}

function Stop-ProcessTree([System.Diagnostics.Process]$Proc) {
    if ($null -eq $Proc) { return }
    try {
        if (-not $Proc.HasExited) {
            & taskkill.exe /PID $Proc.Id /T /F 2>$null | Out-Null
        }
    } catch {}
}

$bridgeProc = $null
$uiProc = $null

try {
    if (-not (Test-Path (Join-Path $RootDir ".env"))) {
        Write-Warning "Файл .env не найден в $RootDir — убедитесь, что BRIDGE_API_KEY задан."
    }

    if (-not $SkipBridge) {
        Write-Host "[1/3] Запуск прокси-моста (start_bridge.ps1 на порту $ProxyPort)..." -ForegroundColor Cyan
        Remove-Item $bridgeOutLog, $bridgeErrLog -Force -ErrorAction SilentlyContinue

        $bridgeArgs = @(
            "-NoProfile",
            "-ExecutionPolicy", "Bypass",
            "-File", (Join-Path $RootDir "start_bridge.ps1"),
            "-Port", "$ProxyPort"
        )
        if ($ModalProfile) {
            $bridgeArgs += @("-ModalProfile", $ModalProfile)
        }

        $bridgeProc = Start-Process -FilePath "powershell.exe" `
            -ArgumentList $bridgeArgs `
            -WorkingDirectory $RootDir `
            -RedirectStandardOutput $bridgeOutLog `
            -RedirectStandardError $bridgeErrLog `
            -WindowStyle Hidden `
            -PassThru

        $deadline = (Get-Date).AddSeconds(60)
        $bridgeReady = $false
        $tunnelLine = ""

        while ((Get-Date) -lt $deadline) {
            if ($bridgeProc.HasExited) {
                $errTail = if (Test-Path $bridgeErrLog) { Get-Content $bridgeErrLog -Tail 20 -Raw } else { "" }
                throw "start_bridge.ps1 завершился с кодом $($bridgeProc.ExitCode).`n$errTail"
            }
            if (Test-Path $bridgeOutLog) {
                $match = Select-String -Path $bridgeOutLog -Pattern "Tunnel\s*:\s*tcp://" -SimpleMatch:$false -ErrorAction SilentlyContinue | Select-Object -First 1
                if ($match) {
                    $tunnelLine = $match.Line.Trim()
                    $bridgeReady = $true
                    break
                }
            }
            Start-Sleep -Milliseconds 400
        }

        if (-not $bridgeReady) {
            throw "Мост не вышел в готовность за 60 сек. Проверьте $bridgeOutLog и $bridgeErrLog"
        }
        Write-Host "      Мост активен ($tunnelLine)" -ForegroundColor Green
    } else {
        Write-Host "[1/3] Пропуск запуска моста (-SkipBridge)." -ForegroundColor Yellow
    }

    Write-Host "[2/3] Запуск Web UI агента (http://127.0.0.1:$UiPort)..." -ForegroundColor Cyan
    Remove-Item $uiOutLog, $uiErrLog -Force -ErrorAction SilentlyContinue

    $uiProc = Start-Process -FilePath $PythonExe `
        -ArgumentList @(
            "-m", "uvicorn",
            "agent_ui.server:app",
            "--host", "127.0.0.1",
            "--port", "$UiPort"
        ) `
        -WorkingDirectory $RootDir `
        -RedirectStandardOutput $uiOutLog `
        -RedirectStandardError $uiErrLog `
        -WindowStyle Hidden `
        -PassThru

    $uiUrl = "http://127.0.0.1:$UiPort"
    $uiDeadline = (Get-Date).AddSeconds(25)
    $uiReady = $false

    while ((Get-Date) -lt $uiDeadline) {
        if ($uiProc.HasExited) {
            $errTail = if (Test-Path $uiErrLog) { Get-Content $uiErrLog -Tail 25 -Raw } else { "" }
            throw "Web UI завершился с кодом $($uiProc.ExitCode). Возможно, не установлены зависимости (pip install -r agent_ui\requirements.txt).`n$errTail"
        }
        try {
            $cfg = Invoke-RestMethod -Uri "$uiUrl/api/config" -TimeoutSec 2
            if ($cfg) {
                $uiReady = $true
                break
            }
        } catch {
            # uvicorn ещё стартует
        }
        Start-Sleep -Milliseconds 300
    }

    if (-not $uiReady) {
        throw "Web UI не ответил на $uiUrl/api/config за 25 сек. См. $uiErrLog"
    }

    Write-Host "[3/3] Готово." -ForegroundColor Green
    Write-Host "      Web UI : $uiUrl"
    Write-Host "      Logs   : $LogsDir"
    Write-Host "Нажмите Ctrl+C для остановки Web UI и прокси-моста." -ForegroundColor Yellow

    if (-not $NoBrowser) {
        Start-Process $uiUrl
    }

    while ($true) {
        if ($bridgeProc -and $bridgeProc.HasExited) {
            throw "start_bridge.ps1 неожиданно завершился (код $($bridgeProc.ExitCode)). См. $bridgeErrLog"
        }
        if ($uiProc.HasExited) {
            throw "Web UI неожиданно завершился (код $($uiProc.ExitCode)). См. $uiErrLog"
        }
        Start-Sleep -Milliseconds 500
    }
}
finally {
    Write-Host "`nОстановка Web UI и прокси-моста..." -ForegroundColor Yellow
    Stop-ProcessTree $uiProc
    Stop-ProcessTree $bridgeProc
    Write-Host "Все процессы остановлены." -ForegroundColor Green
}
