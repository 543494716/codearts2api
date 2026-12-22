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
echo  环境变量: C2A_AUTO_CLOSE=1  占用中的旧 exe 直接关掉，不再询问
echo            C2A_NO_PAUSE=1    结束时不停顿（脚本/CI 调用本脚本时用）
echo ==========================================================

echo.
echo [1/6] 定位工具链
rem 双击运行时 PATH 往往只有 system32，所以除了 PATH 还要探本地 tools 目录，
rem 否则会在这一步直接失败、窗口一闪而过。
set "TOOLS_DIR=E:\test\tools"

rem 双击时 PATH 可能连 PowerShell 目录都没有，后面第 5/6 步要用它，先解析绝对路径。
set "PS_EXE="
for %%I in (powershell.exe) do if not "%%~$PATH:I"=="" set "PS_EXE=%%~$PATH:I"
if not defined PS_EXE if exist "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" set "PS_EXE=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
if not defined PS_EXE (
  echo   [x] 找不到 powershell.exe
  goto :fail
)
rem 加进 PATH：打包器 build-exe.ps1 内部也会 spawn `powershell` 做校验。
for %%I in ("%PS_EXE%") do set "PATH=%%~dpI;%PATH%"
echo   ps   : %PS_EXE%

set "NODE_BIN="
for %%I in (node.exe) do if not "%%~$PATH:I"=="" set "NODE_BIN=%%~$PATH:I"
if not defined NODE_BIN for /f "delims=" %%D in ('dir /b /o-n "%TOOLS_DIR%\node-extract" 2^>nul') do if not defined NODE_BIN if exist "%TOOLS_DIR%\node-extract\%%D\node.exe" set "NODE_BIN=%TOOLS_DIR%\node-extract\%%D\node.exe"
if not defined NODE_BIN if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_BIN=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_BIN if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_BIN=%LOCALAPPDATA%\Programs\nodejs\node.exe"
if not defined NODE_BIN for /f "delims=" %%D in ('dir /b /o-n "%USERPROFILE%\.workbuddy\binaries\node\versions" 2^>nul') do if not defined NODE_BIN if exist "%USERPROFILE%\.workbuddy\binaries\node\versions\%%D\node.exe" set "NODE_BIN=%USERPROFILE%\.workbuddy\binaries\node\versions\%%D\node.exe"
if not defined NODE_BIN (
  echo   [x] 找不到 node.exe：先装 Node 22+，或把 node 目录加进 PATH
  goto :fail
)
for %%I in ("%NODE_BIN%") do set "NODE_DIR=%%~dpI"
set "PATH=%NODE_DIR%;%PATH%"
echo   node : %NODE_BIN%

set "GO_BIN="
for %%I in (go.exe) do if not "%%~$PATH:I"=="" set "GO_BIN=%%~$PATH:I"
if not defined GO_BIN if exist "%TOOLS_DIR%\go\bin\go.exe" set "GO_BIN=%TOOLS_DIR%\go\bin\go.exe"
if not defined GO_BIN if exist "%ProgramFiles%\Go\bin\go.exe" set "GO_BIN=%ProgramFiles%\Go\bin\go.exe"
if not defined GO_BIN (
  echo   [x] 找不到 go.exe：打包需要 Go 1.22+（只用于编译启动器）
  echo       可装到 %TOOLS_DIR%\go\bin\，或把 go 目录加进 PATH
  goto :fail
)
for %%I in ("%GO_BIN%") do set "PATH=%%~dpI;%PATH%"
echo   go   : %GO_BIN%

set "PNPM_BIN="
for %%I in (pnpm.cmd) do if not "%%~$PATH:I"=="" set "PNPM_BIN=%%~$PATH:I"
if not defined PNPM_BIN if exist "%TOOLS_DIR%\pnpm\pnpm.cmd" set "PNPM_BIN=%TOOLS_DIR%\pnpm\pnpm.cmd"
if not defined PNPM_BIN if exist "vendor\pnpm\bin\pnpm.cjs" set "PNPM_BIN=%CD%\vendor\pnpm\bin\pnpm.cjs"
if defined PNPM_BIN (
  for %%I in ("%PNPM_BIN%") do set "PATH=%%~dpI;%PATH%"
  echo   pnpm : %PNPM_BIN%
) else (
  echo   pnpm : [!] 未找到，仅在首次准备运行期依赖时需要
)
echo   工具链就绪

echo.
echo [2/6] 构建前端 + 后端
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
echo [3/6] 准备运行时依赖
if exist "build\stage-app\node_modules" (
  echo   复用 build\stage-app\node_modules
  goto :pack
)
if not defined PNPM_BIN (
  echo   [x] 需要 pnpm 才能在 build\stage-app 安装生产依赖
  goto :fail
)
echo   首次打包：在 build\stage-app 安装生产依赖
if not exist "build\stage-app" md "build\stage-app"
copy /y package.json "build\stage-app\" >nul
if exist pnpm-lock.yaml copy /y pnpm-lock.yaml "build\stage-app\" >nul
if exist pnpm-workspace.yaml copy /y pnpm-workspace.yaml "build\stage-app\" >nul
if exist patches xcopy "patches" "build\stage-app\patches" /e /i /y >nul
pushd "build\stage-app"
call "%PNPM_BIN%" install --prod --frozen-lockfile --config.node-linker=hoisted
set "RC=!ERRORLEVEL!"
popd
if not "!RC!"=="0" goto :fail

:pack
rem 内置 pnpm：插件安装器 spawn 的是随程序分发的 pnpm。
rem 载荷只收 build\stage-app\node_modules，所以这里把 vendor\pnpm 复制进去；
rem 运行期按 node_modules/pnpm/bin/pnpm.cjs 定位（见 src/modules/plugin-market）。
if exist "build\stage-app\node_modules\pnpm\bin\pnpm.cjs" (
  echo   载荷已含内置 pnpm
) else if exist "vendor\pnpm\bin\pnpm.cjs" (
  echo   复制内置 pnpm 进载荷：vendor\pnpm -^> build\stage-app\node_modules\pnpm
  xcopy "vendor\pnpm" "build\stage-app\node_modules\pnpm" /e /i /y >nul
  if errorlevel 1 goto :fail
) else (
  echo   [!] 缺少 vendor\pnpm：打包后无法安装插件（可用 CODEARTS2API_PNPM_BIN 指定）
)

echo.
echo [4/6] 关闭占用中的旧 %APP_NAME%.exe
rem 目标文件被占用时后面的拼接会失败（写 exe 被拒），所以先处理。
call :close_running
if errorlevel 1 goto :fail

echo.
echo [5/6] 打包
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
rem go 在 PATH 里，打包器编译启动器时直接可用。
call "%PS_EXE%" -NoProfile -ExecutionPolicy Bypass -File "%PACK_PS1%" -AppName %APP_NAME% -NodeEntry dist-server/index.js -Port %PORT% -BindHost %BIND_HOST% -ExtraEnv "CODEARTS2API_ADMIN_KEY=%ADMIN_KEY%"
if errorlevel 1 goto :fail

echo.
echo [6/6] 校验产物
set "OUT_EXE=build\%APP_NAME%.exe"
if not exist "%OUT_EXE%" (
  echo   [x] 没生成 %OUT_EXE%
  goto :fail
)
rem 可写性检查：文件仍被进程握着时这里会失败，明确报出来而不是留给下次踩坑。
call "%PS_EXE%" -NoProfile -Command "try { [System.IO.File]::Open((Resolve-Path '%OUT_EXE%'), 'Open', 'ReadWrite', 'None').Dispose(); exit 0 } catch { exit 1 }"
if errorlevel 1 (
  echo   [!] %OUT_EXE% 可能仍被占用
) else (
  echo   文件可写，无占用
)

echo.
for %%F in ("build\%APP_NAME%.exe") do echo   产物: %%~fF  ^(%%~zF 字节^)
echo   完成。双击 exe 即可运行（首次启动会解包 runtime\）。
call :pause_if_needed
exit /b 0

rem ── 子过程 ───────────────────────────────────────────────────────────────
:close_running
tasklist /fi "imagename eq %APP_NAME%.exe" 2>nul | find /i "%APP_NAME%.exe" >nul
if errorlevel 1 (
  echo   没有在运行
  exit /b 0
)
set "RUNNING_PID="
for /f "tokens=2 delims=," %%P in ('tasklist /fi "imagename eq %APP_NAME%.exe" /fo csv /nh 2^>nul') do if not defined RUNNING_PID set "RUNNING_PID=%%~P"
if /i "%C2A_AUTO_CLOSE%"=="1" (
  echo   C2A_AUTO_CLOSE=1，直接关闭 ^(pid=%RUNNING_PID%^)
  goto :cr_kill
)
echo   [!] %APP_NAME%.exe 正在运行 ^(pid=%RUNNING_PID%^)：
echo       它会占住 build\%APP_NAME%.exe 导致打包失败，必须先退出。
set "ANSWER="
set /p "ANSWER=       现在关闭它并继续？[Y/n] "
if /i "%ANSWER%"=="n" (
  echo   已取消。请退出 %APP_NAME% 后重跑本脚本。
  exit /b 1
)

:cr_kill
taskkill /f /im "%APP_NAME%.exe" >nul 2>&1
rem 等句柄真正释放，否则紧接着写 exe 仍会被拒。
for /l %%N in (1,1,20) do (
  tasklist /fi "imagename eq %APP_NAME%.exe" 2>nul | find /i "%APP_NAME%.exe" >nul
  if errorlevel 1 goto :cr_gone
  ping -n 2 127.0.0.1 >nul
)
echo   [!] 20 秒后 %APP_NAME%.exe 仍在运行，请手动结束后重跑。
exit /b 1
:cr_gone
echo   已关闭
exit /b 0

:pause_if_needed
if /i "%C2A_NO_PAUSE%"=="1" exit /b 0
echo.
echo 按任意键关闭此窗口...
pause >nul
exit /b 0

:fail
echo.
echo [x] 打包失败：见上方日志，或 build\logs\ 下的记录。
call :pause_if_needed
exit /b 1
