@echo off
rem Esporta il patrimonio da My_future_is_now.xlsx e lo pubblica sul sito (commit + push).
rem Doppio clic dopo aver aggiornato e salvato l'Excel.
cd /d "%~dp0"
set "PY=%LOCALAPPDATA%\Programs\Python\Python312\python.exe"
if not exist "%PY%" set "PY=python"
"%PY%" -c "import openpyxl" 2>nul || "%PY%" -m pip install -q openpyxl
"%PY%" scripts\export_patrimonio.py --publish
pause
