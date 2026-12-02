@echo off
rem Double-click to use the practice POS from another computer or tablet on the home
rem network (needs Start-Cassidys-POS.cmd running). Stop-Second-Computer.cmd turns it off.
rem See docs\runbooks\try-it.md.
title Cassidy's POS, second computer
cd /d "%~dp0"
node scripts\home\second-computer.mjs %*
rem The window stays open: the addresses and the pairing code are printed in it. The four
rem screens keep running after it is closed.
echo.
pause
