@echo off
setlocal DisableDelayedExpansion
node "%~dp0magpie-usage-hook.mjs"
exit /b 0
