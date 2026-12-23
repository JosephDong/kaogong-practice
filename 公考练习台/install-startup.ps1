param([switch]$Remove)

$ErrorActionPreference = 'Stop'
$launcher = Join-Path $PSScriptRoot 'open-exam.ps1'
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$startup = [Environment]::GetFolderPath('Startup')
$desktop = [Environment]::GetFolderPath('DesktopDirectory')
$description = 'Gongkao local practice service'
$shell = New-Object -ComObject WScript.Shell
$links = @(
    @{ Path = (Join-Path $startup 'Gongkao Practice Startup.lnk'); OpenBrowser = $false },
    @{ Path = (Join-Path $desktop 'Gongkao Practice.lnk'); OpenBrowser = $true }
)

# Check ownership before replacing or removing any existing shortcuts.
foreach ($link in $links) {
    if (Test-Path -LiteralPath $link.Path) {
        $existing = $shell.CreateShortcut($link.Path)
        if ($existing.Description -ne $description -or $existing.TargetPath -ne $powershell) {
            throw "An unrelated shortcut already exists: $($link.Path)"
        }
    }
}

if ($Remove) {
    foreach ($link in $links) {
        if (Test-Path -LiteralPath $link.Path) { Remove-Item -LiteralPath $link.Path }
    }
    Write-Output 'Removed Gongkao startup and desktop shortcuts. The current service was not stopped.'
    return
}

# Verify Python and service availability before installing startup shortcuts.
& $launcher
foreach ($link in $links) {
    $shortcut = $shell.CreateShortcut($link.Path)
    $shortcut.TargetPath = $powershell
    $shortcut.Arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $launcher + '"'
    if ($link.OpenBrowser) { $shortcut.Arguments += ' -OpenBrowser' }
    $shortcut.WorkingDirectory = $PSScriptRoot
    $shortcut.WindowStyle = 7
    $shortcut.Description = $description
    $shortcut.IconLocation = (Join-Path $env:SystemRoot 'System32\shell32.dll') + ',13'
    $shortcut.Save()
    Write-Output "Installed: $($link.Path)"
}
