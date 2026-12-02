$ErrorActionPreference = 'Stop'
$taskRoot = $PSScriptRoot
$taskRuntimeFile = Join-Path $taskRoot 'data\runtime.json'
if (Test-Path -LiteralPath $taskRuntimeFile) {
    try {
        $taskExisting = Get-Content -LiteralPath $taskRuntimeFile -Raw | ConvertFrom-Json
        $taskReply = Invoke-WebRequest -Uri "http://127.0.0.1:$($taskExisting.port)/" -UseBasicParsing -TimeoutSec 2
        if ($taskReply.Content -match 'Discord History Migrator') {
            Start-Process $taskExisting.url
            exit 0
        }
    } catch { }
}
$taskNode = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source
if (-not $taskNode) {
    $taskBundledNode = Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe'
    if (Test-Path -LiteralPath $taskBundledNode) { $taskNode = $taskBundledNode }
}
if (-not $taskNode) { throw 'Node.js 22 or newer is required. Install Node.js, then reopen this launcher.' }
$taskData = Join-Path $taskRoot 'data'
New-Item -ItemType Directory -Force -Path $taskData | Out-Null
$taskOut = Join-Path $taskData 'server.log'
$taskErr = Join-Path $taskData 'server-error.log'
$taskStartedAt = Get-Date
Start-Process -FilePath $taskNode -ArgumentList @(('"' + (Join-Path $taskRoot 'server.mjs') + '"')) -WorkingDirectory $taskRoot -WindowStyle Hidden -RedirectStandardOutput $taskOut -RedirectStandardError $taskErr | Out-Null
for ($taskAttempt = 0; $taskAttempt -lt 40; $taskAttempt++) {
    Start-Sleep -Milliseconds 250
    if ((Test-Path -LiteralPath $taskRuntimeFile) -and (Get-Item -LiteralPath $taskRuntimeFile).LastWriteTime -ge $taskStartedAt.AddSeconds(-1)) {
        $taskRuntime = Get-Content -LiteralPath $taskRuntimeFile -Raw | ConvertFrom-Json
        Start-Process $taskRuntime.url
        exit 0
    }
}
throw "The migrator did not start. See $taskErr"
