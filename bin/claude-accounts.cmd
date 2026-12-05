@echo off
rem claude-accounts on Windows: runs claude-accounts.ps1, which PowerShell's default policy would refuse to start.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0claude-accounts.ps1" %*
