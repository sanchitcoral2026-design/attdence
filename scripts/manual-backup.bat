@echo off
cd /d "%~dp0.."
if not exist backups mkdir backups
for /f "tokens=2-4 delims=/ " %%a in ('date /t') do set mydate=%%c-%%a-%%b
copy /Y coral_marine.db "backups\coral_marine_%mydate%.db"
echo Backup completed in backups folder.
pause
