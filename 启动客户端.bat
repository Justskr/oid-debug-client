@echo off
setlocal
cd /d "%~dp0"
python -c "import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)" >nul 2>nul
if not errorlevel 1 goto run_python
py -3 -c "import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)" >nul 2>nul
if not errorlevel 1 goto run_py
echo Python 3.8 or later is required. Check the Python installation and PATH.
pause
exit /b 1

:run_python
python client.py --open %*
goto done

:run_py
py -3 client.py --open %*

:done
if errorlevel 1 (
    echo The client did not exit successfully. See the message above.
    pause
    exit /b 1
)
exit /b 0
