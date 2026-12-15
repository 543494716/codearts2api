@echo off
setlocal enabledelayedexpansion
chcp 65001 >nul
cd /d "%~dp0"

set "APP_NAME=codearts2api"
set "PORT=%~1"
if "%PORT%"=="" set "PORT=8080"
set "ADMIN_KEY=%~2"
if "%ADMIN_KEY%"=="" set "ADMIN_KEY=123456"
set "BIND_HOST=%~3"
if "%BIND_HOST%"=="" set "BIND_HOST=0.0.0.0"

echo ==========================================================
echo  codearts2api  ^> 单文件 exe
echo  port=%PORT%   bind=%BIND_HOST%   admin key=%ADMIN_KEY%
echo  用法: build-exe.bat [端口] [管理密钥] [监听地址]
echo ==========================================================

echo.
echo [1/5] 定位工具链
set "NODE_BIN="
for %%I in (node.exe) do if not "%%~$PATH:I"=="" set "NODE_BIN=%%~$PATH:I"
if not defined NODE_BIN if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_BIN=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_BIN if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_BIN=%LOCALAPPDATA%\Programs\nodejs\node.exe"
if not defined NODE_BIN for /f "delims=" %%D in ('dir /b /o-n "%USERPROFILE%\.workbuddy\binaries\node\versions" 2^>nul') do if not defined NODE_BIN if exist "%USERPROFILE%\.workbuddy\binaries\node\versions\%%D\node.exe" set "NODE_BIN=%USERPROFILE%\.workbuddy\binaries\node\versions\%%D\node.exe"
if not defined NODE_BIN (
  echo   [x] 找不到 node.exe：先装 Node 22+，或把 node 目录加进 PATH
  goto :fail
)
for %%I in ("%NODE_BIN%") do set "PATH=%%~dpI;%PATH%"
echo   node : %NODE_BIN%
where go >nul 2>nul
if errorlevel 1 (
  echo   [x] 找不到 go.exe：打包需要 Go 1.22+（只用于编译启动器）
  goto :fail
)
echo   go   : ok

echo.
echo [2/5] 构建前端 + 后端
if exist "node_modules\.bin\vp.cmd" (
  call "node_modules\.bin\vp.cmd" build
) else (
  call pnpm run build:web
)
if errorlevel 1 goto :fail
if exist "node_modules\.bin\tsc.cmd" (
  call "node_modules\.bin\tsc.cmd" -p tsconfig.server.json
) else (
  call pnpm run build:server
)
if errorlevel 1 goto :fail
echo   dist\ + dist-server\ 就绪

echo.
echo [3/5] 准备运行时依赖
if exist "build\stage-app\node_modules" (
  echo   复用 build\stage-app\node_modules
  goto :pack
)
echo   首次打包：在 build\stage-app 安装生产依赖
if not exist "build\stage-app" md "build\stage-app"
copy /y package.json "build\stage-app\" >nul
if exist pnpm-lock.yaml copy /y pnpm-lock.yaml "build\stage-app\" >nul
if exist pnpm-workspace.yaml copy /y pnpm-workspace.yaml "build\stage-app\" >nul
if exist patches xcopy "patches" "build\stage-app\patches" /e /i /y >nul
where pnpm >nul 2>nul
if errorlevel 1 (
  echo   [x] 缺少 pnpm：请先手动把生产依赖装到 build\stage-app\node_modules
  goto :fail
)
pushd "build\stage-app"
call pnpm install --prod --frozen-lockfile --config.node-linker=hoisted
set "RC=!ERRORLEVEL!"
popd
if not "!RC!"=="0" goto :fail

:pack
echo.
echo [4/5] 检查是否有同名 exe 正在运行
tasklist /fi "imagename eq %APP_NAME%.exe" 2>nul | find /i "%APP_NAME%.exe" >nul
if not errorlevel 1 (
  echo   [!] %APP_NAME%.exe 正在运行，先关掉它再打包（否则覆盖失败）
  goto :fail
)

echo.
echo [5/5] 打包
set "PACK_PS1="
if exist "%USERPROFILE%\.codebuddy\skills\desktop-exe-packager\scripts\build-exe.ps1" set "PACK_PS1=%USERPROFILE%\.codebuddy\skills\desktop-exe-packager\scripts\build-exe.ps1"
if not defined PACK_PS1 if exist "%USERPROFILE%\.workbuddy\skills\desktop-exe-packager\scripts\build-exe.ps1" set "PACK_PS1=%USERPROFILE%\.workbuddy\skills\desktop-exe-packager\scripts\build-exe.ps1"
if not defined PACK_PS1 if exist "build\build-exe.ps1" if exist "assets\launcher" set "PACK_PS1=build\build-exe.ps1"
if not defined PACK_PS1 (
  echo   [x] 找不到打包器 build-exe.ps1
  echo       装 CodeBuddy 的 desktop-exe-packager skill，或把它的 assets\ 复制到本项目根
  goto :fail
)
echo   脚本: %PACK_PS1%
call powershell -NoProfile -ExecutionPolicy Bypass -File "%PACK_PS1%" -AppName %APP_NAME% -NodeEntry dist-server/index.js -Port %PORT% -BindHost %BIND_HOST% -ExtraEnv "CODEARTS2API_ADMIN_KEY=%ADMIN_KEY%"
if errorlevel 1 goto :fail

echo.
for %%F in ("build\%APP_NAME%.exe") do echo   产物: %%~fF  ^(%%~zF 字节^)
echo   完成。双击 exe 即可运行（首次启动会解包 runtime\）。
exit /b 0

:fail
echo.
echo [x] 打包失败：看上方日志，或 build\logs\ 下的记录。
exit /b 1
