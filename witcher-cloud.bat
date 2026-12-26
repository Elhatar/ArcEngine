@echo off
rem ==========================================================================
rem  Witcher: Old World - publish to free Cloudflare hosting.
rem  Needs Node.js 22+ and a free Cloudflare account (the browser opens to sign in).
rem  The first run asks for your *.workers.dev name; the address is printed at the end.
rem  Run it again to publish a new version. Details: witcher\cloud\README.md
rem ==========================================================================
setlocal
cd /d "%~dp0witcher\cloud"
where node >nul 2>nul
if errorlevel 1 (
    echo   [x] Node.js not found in PATH. Install it from https://nodejs.org/ ^(LTS^).
    pause
    exit /b 1
)
node build.mjs
if errorlevel 1 (
    pause
    exit /b 1
)
call npx --yes wrangler@4 deploy
pause
endlocal
