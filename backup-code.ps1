# eHajiri nightly CODE backup: commit all changes, then push to GitHub.
# Code only - the database, .env files and uploaded files are NOT included.
# Run by the scheduled task "eHajiriCodeBackup". Results go to backup-code.log.
# Exit codes: 0 = pushed, 1 = failed, 2 = committed on this server but not pushed.

$ErrorActionPreference = 'Continue'
$repo   = $PSScriptRoot
$branch = 'clean-master'
$log    = Join-Path $repo 'backup-code.log'

# Never wait for a password prompt in an unattended run.
$env:GIT_TERMINAL_PROMPT = '0'
$env:GCM_INTERACTIVE     = 'never'

function Write-Log($message) {
    Add-Content -Path $log -Value "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')  $message" -Encoding utf8
}

function Invoke-Git {
    $output = (& git -C $repo @args 2>&1 | ForEach-Object { "$_" }) -join ' | '
    if ($LASTEXITCODE -ne 0) {
        Write-Log "FAILED: git $($args -join ' ') -> $output"
        exit 1
    }
}

$current = & git -C $repo branch --show-current
if ($current -ne $branch) {
    Write-Log "FAILED: expected branch '$branch' but found '$current'. Nothing was backed up."
    exit 1
}

# 1. Commit on this server
Invoke-Git add -A
& git -C $repo diff --cached --quiet
if ($LASTEXITCODE -eq 1) {
    Invoke-Git commit -m "Backup $(Get-Date -Format 'yyyy-MM-dd HH:mm')"
    Write-Log "Committed $(& git -C $repo rev-parse --short HEAD)"
} elseif ($LASTEXITCODE -eq 0) {
    Write-Log 'No new changes to commit'
} else {
    Write-Log 'FAILED: could not check for changes'
    exit 1
}

# 2. Push only if GitHub confirms the repository is private.
#    Asked without any sign-in: 200 = anyone can read it, 401 = private.
$url = (& git -C $repo remote get-url origin) -replace '\.git$', ''
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
try {
    $response = Invoke-WebRequest -Uri "$url.git/info/refs?service=git-upload-pack" -UseBasicParsing -TimeoutSec 30
    $status = [int]$response.StatusCode
} catch {
    $status = [int]$_.Exception.Response.StatusCode
}

if ($status -eq 200) {
    Write-Log 'PUSH SKIPPED: the GitHub repository is PUBLIC. Make it private; the next run will push.'
    exit 2
}
if ($status -ne 401) {
    Write-Log "PUSH SKIPPED: could not confirm the repository is private (HTTP status $status)."
    exit 2
}

Invoke-Git push origin $branch
Write-Log "Pushed $(& git -C $repo rev-parse --short HEAD) to GitHub"
exit 0
