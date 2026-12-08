@echo off
title L400 Remote
rem Double-click to open the L400 Remote in Edge. Keep this window open while using it.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0serve.ps1"
if errorlevel 1 pause
