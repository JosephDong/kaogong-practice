@echo off
setlocal
py -3 -c "import sys; sys.exit(sys.version_info < (3,8))" >nul 2>&1
if not errorlevel 1 (
    py -3 "%~dp0start.py" %*
    goto finished
)
python -c "import sys; sys.exit(sys.version_info < (3,8))" >nul 2>&1
if not errorlevel 1 (
    python "%~dp0start.py" %*
    goto finished
)
echo Python 3.8 or newer is required. Install Python from https://www.python.org/downloads/
echo Then extract the ZIP and double-click start.cmd again.
pause
exit /b 1
:finished
if errorlevel 1 pause
