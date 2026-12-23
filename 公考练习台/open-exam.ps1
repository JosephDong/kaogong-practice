param([switch]$OpenBrowser)

$ErrorActionPreference = 'Stop'
$port = 25137
$baseUrl = "http://127.0.0.1:$port"
$serviceId = 'gongkao-practice-local'

function Show-ExamAddress {
    $url = "$baseUrl/exam.html"
    if ($OpenBrowser) { Start-Process -FilePath $url }
    Write-Output $url
}

function Test-ExamService {
    try {
        $health = Invoke-RestMethod -Uri "$baseUrl/api/health" -TimeoutSec 1
        return $health.service -eq $serviceId -and $health.schemaVersion -eq 1
    } catch {
        return $false
    }
}

if (Test-ExamService) {
    Show-ExamAddress
    return
}

$probe = New-Object System.Net.Sockets.TcpClient
try {
    $connection = $probe.ConnectAsync('127.0.0.1', $port)
    $occupied = $connection.Wait(300) -and $probe.Connected
} catch {
    $occupied = $false
} finally {
    $probe.Dispose()
}
if ($occupied) {
    if (Test-ExamService) {
        Show-ExamAddress
        return
    }
    throw "Port $port is in use by a different service."
}

$python = $null
$pythonArguments = @()
foreach ($pythonName in @('py', 'python')) {
    foreach ($candidate in @(Get-Command $pythonName -CommandType Application -ErrorAction SilentlyContinue)) {
        $candidateArguments = @()
        if ($pythonName -eq 'py') { $candidateArguments += '-3' }
        try {
            & $candidate.Source @candidateArguments -c 'import sys; sys.exit(sys.version_info < (3, 8))' 2>&1 | Out-Null
            if ($LASTEXITCODE -eq 0) {
                $python = $candidate
                $pythonArguments = $candidateArguments
                break
            }
        } catch { }
    }
    if ($python) { break }
}
if (-not $python) {
    throw 'Python 3.8 or newer is required to start Gongkao Practice.'
}

$serverScript = Join-Path -Path $PSScriptRoot -ChildPath 'server.py'
$logDirectory = Join-Path $PSScriptRoot 'records'
New-Item -ItemType Directory -Path $logDirectory -Force | Out-Null
$pythonArguments += @(('"' + $serverScript + '"'), '--port', "$port")
$instance = Start-Process -FilePath $python.Source -ArgumentList $pythonArguments `
    -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput (Join-Path $logDirectory 'service-output.log') `
    -RedirectStandardError (Join-Path $logDirectory 'service-error.log')

for ($attempt = 0; $attempt -lt 35; $attempt++) {
    if (Test-ExamService) {
        Show-ExamAddress
        return
    }
    if ($instance.HasExited) {
        throw "Gongkao Practice exited before its health check succeeded. Exit code: $($instance.ExitCode)."
    }
    Start-Sleep -Milliseconds 200
}
throw 'Gongkao Practice did not respond at its loopback address.'
