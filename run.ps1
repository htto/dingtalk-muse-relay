# Windows PowerShell launcher: loads .env next to this script, then runs the bridge.
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
if (Test-Path ".env") {
    Get-Content ".env" | ForEach-Object {
        $line = $_.Trim()
        if ($line -and -not $line.StartsWith("#") -and $line.Contains("=")) {
            $parts = $line.Split("=", 2)
            $value = $parts[1].Trim().Trim('"')
            [Environment]::SetEnvironmentVariable($parts[0].Trim(), $value, "Process")
        }
    }
}
if (Test-Path ".venv\Scripts\python.exe") {
    & ".venv\Scripts\python.exe" bridge.py
} else {
    & python bridge.py
}
