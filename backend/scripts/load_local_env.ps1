param(
    [string]$EnvPath = (Join-Path (Split-Path -Parent $PSScriptRoot) ".env.local")
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path -LiteralPath $EnvPath)) {
    throw "Environment file not found: $EnvPath"
}

$lines = Get-Content -LiteralPath $EnvPath -Encoding UTF8
foreach ($line in $lines) {
    if ([string]::IsNullOrWhiteSpace($line)) {
        continue
    }

    $trimmedStart = $line.TrimStart()
    if ($trimmedStart.StartsWith("#")) {
        continue
    }

    $eqIndex = $line.IndexOf("=")
    if ($eqIndex -lt 1) {
        continue
    }

    $key = $line.Substring(0, $eqIndex).Trim()
    $val = $line.Substring($eqIndex + 1)

    if ($val.Length -ge 2) {
        $first = $val[0]
        $last = $val[$val.Length - 1]
        if (($first -eq '"' -and $last -eq '"') -or ($first -eq "'" -and $last -eq "'")) {
            $val = $val.Substring(1, $val.Length - 2)
        }
    }

    [Environment]::SetEnvironmentVariable($key, $val, "Process")
}

$requiredKeys = @(
    "PGHOST",
    "PGPORT",
    "PGDATABASE",
    "PGUSER",
    "PGPASSWORD",
    "N8N_IDEMPOTENCY_SECRET",
    "N8N_WEBHOOK_SECRET",
    "AERS_SUPABASE_URL",
    "N8N_BLOCK_ENV_ACCESS_IN_NODE"
)

$missingCount = 0
Write-Host "AERS Local Environment Check:"
foreach ($k in $requiredKeys) {
    $current = [Environment]::GetEnvironmentVariable($k, "Process")
    if ([string]::IsNullOrEmpty($current)) {
        Write-Host ("  {0}: MISSING" -f $k)
        $missingCount++
    } else {
        Write-Host ("  {0}: SET" -f $k)
    }
}

$script:AersMissingEnvCount = $missingCount
