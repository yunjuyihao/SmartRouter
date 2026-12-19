@echo off
cd /d %~dp0
echo Starting SmartRouter manager, first start takes about 10 seconds...
call pnpm dev:manager
pause
