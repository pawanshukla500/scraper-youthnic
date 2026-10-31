@echo off
title Flipkart Seller Hub Login & VPS Sync
color 0b
echo ============================================================
echo   Flipkart Seller Hub Interactive Login ^& VPS Sync
echo   Account: Vbexports@outlook.com
echo ============================================================
echo.
cd /d "%~dp0"
node scripts/local-seller-login.js
echo.
pause
