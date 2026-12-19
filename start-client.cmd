@echo off
cd /d "%~dp0"
echo Starting SmartRouter client, first start takes about 10 seconds...
call pnpm dev:client
pause
