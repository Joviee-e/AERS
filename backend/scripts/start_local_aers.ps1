param(
    [switch]$CheckOnly,
    [switch]$Restart
)

$ErrorActionPreference = "Stop"
$backendRoot = Split-Path -Parent $PSScriptRoot
$loaderScript = Join-Path $PSScriptRoot "load_local_env.ps1"

. $loaderScript

if ($script:AersMissingEnvCount -gt 0) {
    Write-Error "Cannot start local AERS stack: $($script:AersMissingEnvCount) required environment variable(s) are MISSING in .env.local."
    exit 1
}

if ($CheckOnly) {
    Write-Host "All required variables are SET."
    exit 0
}

foreach ($port in @(54321, 5678)) {
    $existing = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
    if ($null -ne $existing) {
        if ($Restart) {
            $pids = $existing | Select-Object -ExpandProperty OwningProcess -Unique
            foreach ($procId in $pids) {
                if ($procId -gt 0) {
                    Write-Host "Stopping existing process on port $port (PID $procId)..."
                    Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
                }
            }
            Start-Sleep -Seconds 2
        } else {
            Write-Error "Port $port is already in use. Re-run with -Restart so both services start with the updated .env.local environment."
            exit 1
        }
    }
}

Write-Host "Starting AERS local idempotency adapter on http://127.0.0.1:54321 ..."
Start-Process -FilePath "deno" -WorkingDirectory $backendRoot -ArgumentList @(
    "run",
    "--allow-net=127.0.0.1:54321",
    "--allow-env",
    "--allow-run=C:\Program Files\PostgreSQL\17\bin\psql.exe",
    "scripts\local_idempotency_server.ts"
)

$n8nCmd = Get-Command "n8n" -ErrorAction SilentlyContinue
if ($null -ne $n8nCmd) {
    Write-Host "Starting local n8n on http://localhost:5678 ..."
    Start-Process -FilePath $n8nCmd.Source -WorkingDirectory $backendRoot -ArgumentList @("start")
} else {
    Write-Host "Starting local n8n via npx on http://localhost:5678 ..."
    Start-Process -FilePath "npx.cmd" -WorkingDirectory $backendRoot -ArgumentList @("n8n", "start")
}

Write-Host "Local AERS adapter and n8n started with matching .env.local configuration."
