@echo off
setlocal EnableExtensions EnableDelayedExpansion
chcp 65001 >nul 2>&1

rem ============================================================================
rem  codearts2api 单文件 exe 打包
rem
rem  产物: build\codearts2api.exe
rem  双击运行时是原生 WebView2 窗口, 不弹浏览器、不显示控制台。
rem
rem  用法:
rem    build-exe.bat             构建前后端 -> 打包
rem    build-exe.bat /skipbuild  跳过构建, 直接用现有 dist / dist-server 打包
rem    build-exe.bat /clean      先清掉 build\stage 等中间产物再打包
rem
rem  说明:
rem    make-exe.ps1 的 -Rebuild 依赖 build\build-web.cmd / build-server.cmd /
rem    stage-deps.cmd 三个脚本, 它们已不在仓库里。所以这里由 bat 自己跑
rem    等价的 vp build / tsc, 再调不带 -Rebuild 的打包脚本。
rem ============================================================================

set "ROOT=%~dp0"
if "%ROOT:~-1%"=="\" set "ROOT=%ROOT:~0,-1%"
cd /d "%ROOT%" || (echo [ERROR] 无法进入项目目录: %ROOT% & exit /b 1)

set "NODE_BIN=C:\Users\Administrator\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin"
set "NODE_EXE=%NODE_BIN%\node.exe"
set "GO_EXE=E:\test\tools\go\bin\go.exe"
set "PS1=%ROOT%\build\make-exe.ps1"
set "OUT_EXE=%ROOT%\build\codearts2api.exe"
set "LOGDIR=%ROOT%\build\logs"

set "SKIPBUILD=0"
set "DOCLEAN=0"
for %%A in (%*) do (
  if /i "%%~A"=="/skipbuild" set "SKIPBUILD=1"
  if /i "%%~A"=="/clean"     set "DOCLEAN=1"
)

echo.
echo ============================================================
echo   codearts2api - 单文件 exe 打包
echo ============================================================
echo   项目: %ROOT%
echo.

rem ---- 0. 前置检查 -----------------------------------------------------------
if not exist "%NODE_EXE%" (
  echo [ERROR] 找不到 node.exe:
  echo         %NODE_EXE%
  exit /b 1
)
if not exist "%GO_EXE%" (
  echo [ERROR] 找不到 go.exe:
  echo         %GO_EXE%
  exit /b 1
)
if not exist "%PS1%" (
  echo [ERROR] 找不到打包脚本:
  echo         %PS1%
  exit /b 1
)
if not exist "%ROOT%\build\stage-app\node_modules" (
  echo [ERROR] 缺少运行时依赖: build\stage-app\node_modules
  echo         该目录是打包前置产物, 缺失时无法生成 exe。
  exit /b 1
)

for %%V in ("%NODE_EXE%") do set "NODEDIR=%%~dpV"
set "PATH=%NODE_BIN%;%PATH%"

for /f "delims=" %%v in ('"%NODE_EXE%" --version 2^>nul') do set "NODEVER=%%v"
echo   node : %NODEVER%
echo   go   : %GO_EXE%
echo.

if not exist "%LOGDIR%" mkdir "%LOGDIR%" >nul 2>&1

rem ---- 1. 可选清理 -----------------------------------------------------------
if "%DOCLEAN%"=="1" (
  echo [1/4] 清理中间产物...
  if exist "%ROOT%\build\stage"       rd /s /q "%ROOT%\build\stage" 2>nul
  if exist "%ROOT%\build\payload.zip" del /q "%ROOT%\build\payload.zip" 2>nul
  if exist "%ROOT%\build\launcher.exe" del /q "%ROOT%\build\launcher.exe" 2>nul
  if exist "%ROOT%\build\packer.exe"   del /q "%ROOT%\build\packer.exe" 2>nul
  echo       完成
  echo.
) else (
  echo [1/4] 跳过清理 ^(加 /clean 可清理^)
  echo.
)

rem ---- 2. 构建前端 + 后端 ----------------------------------------------------
if "%SKIPBUILD%"=="1" (
  echo [2/4] 跳过构建 ^(/skipbuild^)
  echo.
  if not exist "%ROOT%\dist\index.html" (
    echo [ERROR] dist\index.html 不存在, 无法跳过构建
    exit /b 1
  )
  if not exist "%ROOT%\dist-server\index.js" (
    echo [ERROR] dist-server\index.js 不存在, 无法跳过构建
    exit /b 1
  )
) else (
  echo [2/4] 构建前端和后端...

  if not exist "%ROOT%\node_modules\.bin\vp.CMD" (
    echo [ERROR] 找不到 node_modules\.bin\vp.CMD
    echo         请先安装依赖: pnpm install --frozen-lockfile
    exit /b 1
  )

  rem 注意: echo 里的 `>` 会被 cmd 当成重定向，写 "-> dist\" 会报
  rem       "The system cannot find the path specified."，所以这里一律用 ^> 转义。
  echo       前端 ^-^> dist\
  call "%ROOT%\node_modules\.bin\vp.CMD" build > "%LOGDIR%\web.log" 2>&1
  if errorlevel 1 (
    echo [ERROR] 前端构建失败, 日志: %LOGDIR%\web.log
    echo ----------------------------------------
    powershell -NoProfile -Command "Get-Content -Path '%LOGDIR%\web.log' -Tail 30"
    echo ----------------------------------------
    exit /b 1
  )

  echo       后端 ^-^> dist-server\
  call "%ROOT%\node_modules\.bin\vp.CMD" exec tsc -p tsconfig.server.json > "%LOGDIR%\server.log" 2>&1
  if errorlevel 1 (
    echo [ERROR] 后端构建失败, 日志: %LOGDIR%\server.log
    echo ----------------------------------------
    powershell -NoProfile -Command "Get-Content -Path '%LOGDIR%\server.log' -Tail 30"
    echo ----------------------------------------
    exit /b 1
  )

  if not exist "%ROOT%\dist\index.html" (
    echo [ERROR] 构建后仍未生成 dist\index.html
    exit /b 1
  )
  if not exist "%ROOT%\dist-server\index.js" (
    echo [ERROR] 构建后仍未生成 dist-server\index.js
    exit /b 1
  )
  echo       完成
  echo.
)

rem ---- 3. 调用打包脚本 -------------------------------------------------------
echo [3/4] 收集 / 压缩 / 编译 launcher / 拼装...
if exist "%OUT_EXE%" (
  echo       删除旧产物
  del /q "%OUT_EXE%" 2>nul
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%PS1%"
if errorlevel 1 (
  echo.
  echo [ERROR] 打包失败
  echo         常见原因:
  echo           - build\stage-app\node_modules 缺少运行时依赖
  echo           - Go 编译失败 ^(检查 %GO_EXE%^)
  echo           - 磁盘空间不足
  exit /b 1
)
echo.

rem ---- 4. 校验产物 -----------------------------------------------------------
echo [4/4] 校验产物...
if not exist "%OUT_EXE%" (
  echo [ERROR] 未生成 %OUT_EXE%
  exit /b 1
)

for %%F in ("%OUT_EXE%") do set "EXESIZE=%%~zF"
set /a EXEMB=%EXESIZE%/1048576
echo       路径: %OUT_EXE%
echo       大小: %EXEMB% MB
echo       时间: %~t0

echo.
echo ============================================================
echo   打包完成
echo ============================================================
echo   产物    : %OUT_EXE%
echo   UI      : 原生 WebView2 窗口 ^(无控制台、无浏览器^)
echo   首次运行: 在 exe 旁解出 runtime\
echo   状态目录: exe 旁的 data\
echo   默认密码: 123456
echo   日志    : data\launcher.log, data\server.log
echo ============================================================
echo.

endlocal
exit /b 0
