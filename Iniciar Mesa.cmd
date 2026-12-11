@echo off
rem Abre a mesa: liga o servidor (se ainda nao estiver ligado) e abre http://127.0.0.1:8787 no navegador.
setlocal
cd /d "%~dp0"

set "BUN=%LOCALAPPDATA%\Microsoft\WinGet\Packages\Oven-sh.Bun_Microsoft.Winget.Source_8wekyb3d8bbwe\bun-windows-x64\bun.exe"
if not exist "%BUN%" set "BUN=bun"

powershell -NoProfile -Command "if (Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }"
if not errorlevel 1 goto abrir

if not exist "web\dist\index.html" (
  echo Preparando a interface pela primeira vez...
  pushd web
  "%BUN%" run build
  popd
)

echo Ligando o servidor da mesa...
start "Predict Mesa - servidor (nao feche esta janela)" /min /d "%~dp0server" "%BUN%" src/index.ts

rem Espera o servidor responder (ate ~20 s).
powershell -NoProfile -Command "for ($i=0; $i -lt 40; $i++) { if (Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue) { exit 0 }; Start-Sleep -Milliseconds 500 }; exit 1"
if errorlevel 1 (
  echo O servidor nao respondeu. Veja a janela minimizada "Predict Mesa - servidor".
  pause
  exit /b 1
)

:abrir
start "" "http://127.0.0.1:8787"
endlocal
