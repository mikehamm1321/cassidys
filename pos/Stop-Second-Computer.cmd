@echo off
rem Double-click to turn off the four screens Start-Second-Computer.cmd started. The hub
rem (Start-Cassidys-POS.cmd) keeps running.
title Cassidy's POS, second computer
cd /d "%~dp0"
node scripts\home\second-computer.mjs --stop
pause
