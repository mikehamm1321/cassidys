@echo off
rem Double-click to turn the hub off. The database is left running (it holds the orders).
title Cassidy's POS
cd /d "%~dp0"
node scripts\home\start.mjs --stop
pause
