@echo off
rem Double-click to turn the POS on at home: one hub that serves every screen, then the
rem POS opens in the browser. See docs\runbooks\try-it.md.
title Cassidy's POS
cd /d "%~dp0"
node scripts\home\start.mjs %*
if errorlevel 1 pause
