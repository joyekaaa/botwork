[CmdletBinding()]
param(
    [string]$TaskName = "JobRadarLocalCatchup",
    [string]$ScraperDir = "",
    [switch]$Unregister
)

$ErrorActionPreference = "Stop"

if ([string]::IsNullOrWhiteSpace($ScraperDir)) {
    $ScriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
    $ScraperDir = (Resolve-Path (Join-Path $ScriptDir "..")).Path
}

if ($Unregister) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    Write-Output "Unregistered scheduled task '$TaskName' (if it existed)."
    return
}

$PythonwPath = Join-Path $ScraperDir ".venv\Scripts\pythonw.exe"
if (-not (Test-Path $PythonwPath)) {
    throw "Virtual environment pythonw.exe not found at '$PythonwPath'. Create scraper\.venv and install scraper\requirements.txt first."
}

$RepoRoot = (Resolve-Path (Join-Path $ScraperDir "..")).Path
$HasDotEnv = (Test-Path (Join-Path $ScraperDir ".env")) -or (Test-Path (Join-Path $RepoRoot ".env"))
$HasEnvVars = (-not [string]::IsNullOrWhiteSpace($env:WORKER_BASE_URL)) -and (-not [string]::IsNullOrWhiteSpace($env:INTERNAL_API_TOKEN))
if (-not $HasDotEnv -and -not $HasEnvVars) {
    Write-Warning "Neither .env nor WORKER_BASE_URL/INTERNAL_API_TOKEN environment variables were detected. Copy .env.example to .env before the task runs."
}

$CurrentUser = [Security.Principal.WindowsIdentity]::GetCurrent().Name

$Action = New-ScheduledTaskAction `
    -Execute $PythonwPath `
    -Argument "-m src.cli --mode local-catchup" `
    -WorkingDirectory $ScraperDir

$LogonTrigger = New-ScheduledTaskTrigger -AtLogOn -User $CurrentUser

# PowerShell only exposes -RepetitionInterval/-RepetitionDuration on -Once; copy the pattern onto the weekday trigger.
$RepetitionTemplate = New-ScheduledTaskTrigger `
    -Once `
    -At "09:05" `
    -RepetitionInterval (New-TimeSpan -Minutes 30) `
    -RepetitionDuration (New-TimeSpan -Hours 14 -Minutes 50)

$WeekdayTrigger = New-ScheduledTaskTrigger `
    -Weekly `
    -DaysOfWeek Monday,Tuesday,Wednesday,Thursday,Friday `
    -At "09:05"
$WeekdayTrigger.Repetition = $RepetitionTemplate.Repetition
$WeekdayTrigger.Repetition.StopAtDurationEnd = $false

$Settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -RunOnlyIfNetworkAvailable `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 15)

$Principal = New-ScheduledTaskPrincipal `
    -UserId $CurrentUser `
    -LogonType Interactive `
    -RunLevel Limited

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $Action `
    -Trigger @($LogonTrigger, $WeekdayTrigger) `
    -Settings $Settings `
    -Principal $Principal `
    -Description "Windowless Tier 2 local catch-up runner for Job Radar Discord (Mon-Fri >= 09:05 WIB)" `
    -Force | Out-Null

Write-Output "Registered scheduled task '$TaskName' running '$PythonwPath -m src.cli --mode local-catchup' at logon and every 30 minutes on weekdays."
