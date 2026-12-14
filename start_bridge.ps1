param(
    [int]$Port = 8888,
    [string]$ProxyUser = "bridge",
    [string]$ProxyCountry = "SI",
    [string]$SecretName = "browser-proxy",
    [string]$ProxyScript = "",
    [string]$NgrokToken = "",
    [string]$ModalProfile = ""
)

$ErrorActionPreference = "Stop"
$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $RootDir

# Автопоиск local_proxy.mjs (в src/ или в корне)
if (-not $ProxyScript) {
    if (Test-Path ".\src\local_proxy.mjs") {
        $ProxyScript = ".\src\local_proxy.mjs"
    } elseif (Test-Path ".\local_proxy.mjs") {
        $ProxyScript = ".\local_proxy.mjs"
    } else {
        throw "Не найден local_proxy.mjs (ни в .\src\, ни в корне). Укажите путь через -ProxyScript."
    }
}

# Подхват NGROK_AUTHTOKEN и MODAL_PROFILE из аргумента, окружения или .env
if (-not $NgrokToken) {
    $NgrokToken = $env:NGROK_AUTHTOKEN
}
if (-not $ModalProfile) {
    $ModalProfile = $env:MODAL_PROFILE
}
if (Test-Path ".\.env") {
    $envLines = Get-Content ".\.env" -ErrorAction SilentlyContinue
    if (-not $NgrokToken) {
        $envLine = $envLines | Where-Object { $_ -match "^\s*NGROK_AUTHTOKEN\s*=" } | Select-Object -First 1
        if ($envLine) {
            $NgrokToken = (($envLine -split "=", 2)[1]).Trim().Trim("'`"")
        }
    }
    if (-not $ModalProfile) {
        $profileLine = $envLines | Where-Object { $_ -match "^\s*MODAL_PROFILE\s*=" } | Select-Object -First 1
        if ($profileLine) {
            $ModalProfile = (($profileLine -split "=", 2)[1]).Trim().Trim("'`"")
        }
    }
}
if ($ModalProfile) {
    $env:MODAL_PROFILE = $ModalProfile.Trim()
}

$ngrokCmd = Get-Command "ngrok" -ErrorAction SilentlyContinue
$useExternalNgrok = $null -ne $ngrokCmd

if (-not $useExternalNgrok -and -not $NgrokToken) {
    throw (
        "Команда 'ngrok' не найдена в PATH, а NGROK_AUTHTOKEN не задан. " +
        "Установите ngrok CLI (например: winget install Ngrok.Ngrok) либо передайте токен через " +
        "-NgrokToken <TOKEN> / `$env:NGROK_AUTHTOKEN (тогда будет использован встроенный @ngrok/ngrok)."
    )
}

# Криптостойкий hex-пароль (24 символа)
$bytes = New-Object byte[] 12
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
try {
    $rng.GetBytes($bytes)
} finally {
    $rng.Dispose()
}
$ProxyPass = ([System.BitConverter]::ToString($bytes) -replace "-", "").ToLowerInvariant()

$LogsDir = Join-Path $RootDir "logs"
New-Item -ItemType Directory -Force -Path $LogsDir | Out-Null
$proxyOutLog = Join-Path $LogsDir "local_proxy.out.log"
$proxyErrLog = Join-Path $LogsDir "local_proxy.err.log"
$ngrokOutLog = Join-Path $LogsDir "ngrok.out.log"
$ngrokErrLog = Join-Path $LogsDir "ngrok.err.log"

foreach ($logFile in @($proxyOutLog, $proxyErrLog, $ngrokOutLog, $ngrokErrLog)) {
    if (Test-Path $logFile) {
        Clear-Content -Path $logFile -ErrorAction SilentlyContinue
    }
}

function Test-LocalPort([string]$HostName, [int]$TargetPort, [int]$TimeoutMs = 1000) {
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $async = $client.BeginConnect($HostName, $TargetPort, $null, $null)
        if ($async.AsyncWaitHandle.WaitOne($TimeoutMs, $false)) {
            $client.EndConnect($async)
            return $true
        }
        return $false
    } catch {
        return $false
    } finally {
        $client.Close()
    }
}

function Wait-NgrokTcpUrl([System.Diagnostics.Process]$NgrokProcess, [int]$TimeoutSec = 20) {
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while ((Get-Date) -lt $deadline) {
        if ($NgrokProcess -and $NgrokProcess.HasExited) {
            throw "ngrok завершился с кодом $($NgrokProcess.ExitCode). Проверьте $ngrokOutLog и $ngrokErrLog"
        }
        try {
            $resp = Invoke-RestMethod -Uri "http://127.0.0.1:4040/api/tunnels" -TimeoutSec 2
            $tcp = $resp.tunnels | Where-Object { $_.proto -eq "tcp" -and $_.public_url } | Select-Object -First 1
            if ($tcp) {
                return [string]$tcp.public_url
            }
        } catch {
            # ngrok ещё поднимается
        }
        Start-Sleep -Milliseconds 500
    }
    throw "Не удалось получить TCP-туннель из http://127.0.0.1:4040/api/tunnels за $TimeoutSec сек. Проверьте $ngrokErrLog"
}

function Wait-NgrokSdkUrl([System.Diagnostics.Process]$ProxyProcess, [string]$OutLogPath, [int]$TimeoutSec = 20) {
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while ((Get-Date) -lt $deadline) {
        if ($ProxyProcess -and $ProxyProcess.HasExited) {
            throw "local_proxy.mjs завершился с кодом $($ProxyProcess.ExitCode). Проверьте $proxyOutLog и $proxyErrLog"
        }
        if (Test-Path $OutLogPath) {
            $content = Get-Content -Path $OutLogPath -Raw -ErrorAction SilentlyContinue
            if ($content -match "ngrok TCP tunnel:\s*(tcp://[^\s]+)") {
                return $Matches[1].Trim()
            }
        }
        Start-Sleep -Milliseconds 300
    }
    throw "Не удалось получить TCP-туннель от @ngrok/ngrok за $TimeoutSec сек. Проверьте $proxyOutLog и $proxyErrLog"
}

$proxyProc = $null
$ngrokProc = $null

try {
    # Переменные окружения для local_proxy.mjs и sync_proxy_secret.mjs
    $env:PORT = "$Port"
    $env:PROXY_PORT = "$Port"
    $env:LOCAL_PROXY_PORT = "$Port"
    $env:PROXY_USER = $ProxyUser
    $env:PROXY_PASS = $ProxyPass
    $env:PROXY_USERNAME = $ProxyUser
    $env:PROXY_PASSWORD = $ProxyPass
    $env:PROXY_COUNTRY = $ProxyCountry.ToUpperInvariant()
    $env:MODAL_SECRET_NAME = $SecretName
    if ($NgrokToken) {
        $env:NGROK_AUTHTOKEN = $NgrokToken
    }

    $proxyArgs = @($ProxyScript, "--port", "$Port", "--username", $ProxyUser, "--password", $ProxyPass)
    if (-not $useExternalNgrok) {
        $proxyArgs += "--ngrok"
    }

    Write-Host "[1/4] Запуск локального прокси ($ProxyScript на порту $Port)..." -ForegroundColor Cyan
    if (Test-LocalPort "127.0.0.1" $Port 200) {
        $existingConns = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
        foreach ($conn in $existingConns) {
            $owner = Get-CimInstance Win32_Process -Filter "ProcessId=$($conn.OwningProcess)" -ErrorAction SilentlyContinue
            if ($owner -and $owner.CommandLine -like "*local_proxy.mjs*") {
                Write-Host "      Остановка зависшего local_proxy.mjs (PID $($conn.OwningProcess)) на порту $Port..." -ForegroundColor Yellow
                Stop-Process -Id $conn.OwningProcess -Force -ErrorAction SilentlyContinue
                Start-Sleep -Milliseconds 300
            }
        }
        if (Test-LocalPort "127.0.0.1" $Port 200) {
            throw "Порт 127.0.0.1:$Port уже занят другим процессом. Освободите порт или передайте -Port <номер>."
        }
    }

    $proxyProc = Start-Process -FilePath "node" `
        -ArgumentList $proxyArgs `
        -WorkingDirectory $RootDir `
        -RedirectStandardOutput $proxyOutLog `
        -RedirectStandardError $proxyErrLog `
        -WindowStyle Hidden `
        -PassThru

    $portReady = $false
    for ($i = 0; $i -lt 20; $i++) {
        if ($proxyProc.HasExited) {
            throw "local_proxy.mjs завершился с кодом $($proxyProc.ExitCode). См. $proxyErrLog"
        }
        if (Test-LocalPort "127.0.0.1" $Port 500) {
            $portReady = $true
            break
        }
        Start-Sleep -Milliseconds 300
    }
    if (-not $portReady) {
        throw "Порт 127.0.0.1:$Port не открылся. Проверьте, какую переменную порта читает $ProxyScript, и см. $proxyErrLog"
    }

    if ($useExternalNgrok) {
        Write-Host "[2/4] Запуск ngrok tcp $Port..." -ForegroundColor Cyan
        $ngrokProc = Start-Process -FilePath $ngrokCmd.Source `
            -ArgumentList @("tcp", "$Port", "--log=stdout") `
            -WorkingDirectory $RootDir `
            -RedirectStandardOutput $ngrokOutLog `
            -RedirectStandardError $ngrokErrLog `
            -WindowStyle Hidden `
            -PassThru

        $publicUrl = Wait-NgrokTcpUrl -NgrokProcess $ngrokProc -TimeoutSec 20
    } else {
        Write-Host "[2/4] Подключение встроенного туннеля @ngrok/ngrok (ngrok CLI не найден)..." -ForegroundColor Cyan
        $publicUrl = Wait-NgrokSdkUrl -ProxyProcess $proxyProc -OutLogPath $proxyOutLog -TimeoutSec 20
    }

    $hostPort = $publicUrl -replace "^tcp://", ""
    $proxyUrl = "http://${ProxyUser}:${ProxyPass}@${hostPort}"
    Write-Host "      Туннель активен: $publicUrl" -ForegroundColor Green

    Write-Host "[3/4] Сквозная проверка прокси через api.ipify.org..." -ForegroundColor Cyan
    $curlOut = & curl.exe -sS --max-time 12 -x $proxyUrl "https://api.ipify.org"
    $curlExit = $LASTEXITCODE
    $externalIp = if ($curlOut) { ($curlOut -join "").Trim() } else { "" }
    if ($curlExit -ne 0 -or -not $externalIp) {
        throw "Сквозной тест через $hostPort не прошёл (код $curlExit). Проверьте $proxyErrLog"
    }
    Write-Host "      Внешний IP через мост: $externalIp" -ForegroundColor Green

    $profileLabel = if ($env:MODAL_PROFILE) { " (profile: $($env:MODAL_PROFILE))" } else { "" }
    Write-Host "[4/4] Обновление секрета Modal '$SecretName'$profileLabel..." -ForegroundColor Cyan
    if ($useExternalNgrok -and (Test-Path ".\sync_proxy_secret.mjs")) {
        & node ".\sync_proxy_secret.mjs" $ProxyPass
    } else {
        $modalArgs = @("secret", "create", $SecretName, "PROXY_SERVER=$proxyUrl", "PROXY_COUNTRY=$($env:PROXY_COUNTRY)", "--force")
        if ($env:MODAL_PROFILE) {
            $modalArgs += @("--profile", $env:MODAL_PROFILE)
        }
        if (Get-Command "modal" -ErrorAction SilentlyContinue) {
            & modal @modalArgs
        } else {
            & python -m modal @modalArgs
        }
    }
    if ($LASTEXITCODE -ne 0) {
        throw "Не удалось обновить секрет Modal '$SecretName' (код $LASTEXITCODE)."
    }

    Write-Host ""
    Write-Host "Мост готов и синхронизирован с Modal." -ForegroundColor Green
    Write-Host "  Tunnel : $publicUrl"
    Write-Host "  IP     : $externalIp ($($env:PROXY_COUNTRY))"
    Write-Host "  Logs   : $LogsDir"
    Write-Host "Нажмите Ctrl+C для остановки прокси и ngrok." -ForegroundColor Yellow

    while ($true) {
        if ($proxyProc.HasExited) {
            throw "Процесс local_proxy.mjs неожиданно завершился (код $($proxyProc.ExitCode)). См. $proxyErrLog"
        }
        if ($ngrokProc -and $ngrokProc.HasExited) {
            throw "Процесс ngrok неожиданно завершился (код $($ngrokProc.ExitCode)). См. $ngrokErrLog"
        }
        Start-Sleep -Milliseconds 500
    }
}
finally {
    Write-Host "`nОстановка моста..." -ForegroundColor Yellow
    foreach ($proc in @($ngrokProc, $proxyProc)) {
        if ($proc -and -not $proc.HasExited) {
            try {
                Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
            } catch {}
        }
    }
    Write-Host "Процессы ngrok и local_proxy остановлены." -ForegroundColor Green
}
