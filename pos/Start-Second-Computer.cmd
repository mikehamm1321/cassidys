@echo off
rem Double-click to use the practice POS from another computer or tablet on the home
rem network (needs Start-Cassidys-POS.cmd running). "--stop" turns it off. See
rem docs\runbooks\try-it.md.
title Cassidy's POS, second computer
cd /d "%~dp0"
node scripts\home\second-computer.mjs %*
if errorlevel 1 pause
