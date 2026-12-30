// 桌面版启动器模板（Windows GUI，WebView2 内嵌）
//
// 构建产物布局：
//
//	[ launcher.exe ][ payload.zip ][ magic(16) ][ payloadOffset(uint64 LE) ]
//
// 运行流程：
//  1. 首次运行把 payload 解到 exe 同目录的 runtime\（按 payloadVersion 复用，免重复解包）；
//  2. 起内嵌的 node.exe 跑服务入口，把日志落盘而不是打到 stdout；
//  3. 用 WebView2 开一个原生窗口直接显示界面 —— 不弹浏览器、不弹控制台；
//  4. 关窗时向 node 发 CTRL_BREAK 走优雅退出，超时才强杀。
//
// 设计取舍（都是踩过坑的）：
//   - 不用 go:embed 装 payload：几百 MB 会让 go build 吃满内存，拼装到文件尾更省；
//   - 不解包到临时目录：系统清理临时目录时用户数据会跟着"消失"；
//   - 窗口内嵌而不是拉起浏览器：这是"界面直接做到 exe 上"的核心要求；
//   - 默认只绑 127.0.0.1：默认口令是弱口令，暴露到全网卡风险太高。需要局域网
//     访问时用 build-exe.ps1 -BindHost 0.0.0.0 显式打开（运行期仍可被环境变量
//     HOST 覆盖），并把管理口令换成强口令。
//
// 需要按项目改的地方都集中在「配置区」，通过 -ldflags -X 注入，不必改代码。
package main

import (
	"archive/zip"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	webview2 "github.com/jchv/go-webview2"
)

// 由构建脚本用 -ldflags 注入；内容变化时触发重新解包。
var payloadVersion = "dev"

// ── 配置区：全部由 ldflags 注入，换项目不必改代码 ──────────────────────────
var (
	appTitle    = "MyApp"     // 窗口标题
	appPath     = "/"         // 窗口首屏路径
	defaultPort = "8080"      // 服务端口
	// 绑定的监听地址。默认回环（安全优先）；打包时用 -BindHost 注入，
	// 运行期仍可被环境变量 HOST 覆盖 —— 与后端 resolveHost() 的口径一致。
	bindHost  = "127.0.0.1"
	nodeEntry = "server/index.js" // 服务入口（相对 runtime\）
	nodeArgs    = ""          // 追加给入口的命令行参数（空格分隔，ldflags 注入）
	extraEnv    = ""          // 额外环境变量，形如 "K1=V1;K2=V2"；值里 %RUNTIME% 替换成 runtime 目录
	// 页面加载后自动执行的 JS 表达式（如点击侧栏目标面板）。
	// 空 = 不注入。SPA 首屏渲染是异步的，启动器会轮询重试。
	autoPanelExpr = ""
)

const (
	// trailerMagic 作为「本 exe 带 payload」的判据（16 字节）。
	// 换项目时不用改，只要打包器与启动器一致即可。
	trailerSize = 24

	// createNewProcessGroup = CREATE_NEW_PROCESS_GROUP
	createNewProcessGroup = 0x00000200
)

var trailerMagic = [16]byte{'A', 'P', 'P', '-', 'P', 'A', 'Y', 'L', 'O', 'A', 'D', '-', 'V', '1', '!', '!'}

// resolveNodeArgs 读 payload 里的 app-node-args.txt，让带空格的命令行参数也能用。
// 同 resolveTitle 的动机：-ldflags 的值会被 go 按空格再切一次，含空格的参数
// （如 "--profile prod"）塞不进 ldflags，只能走文件。
func resolveNodeArgs(runtimeDir string) string {
	if data, err := os.ReadFile(filepath.Join(runtimeDir, "app-node-args.txt")); err == nil {
		if text := strings.TrimSpace(string(data)); text != "" {
			return text
		}
	}
	return nodeArgs
}

// resolveTitle 让带空格的标题也能用。
//
// -ldflags 的整串会被 go 按空格再切一次，所以 -X 的值不能含空格。为了让
// "My App" 这类常见标题仍然可用，构建脚本会在 payload 根目录写一个 app-title.txt，
// 启动时优先读它；读不到才退回 ldflags 注入的 appTitle。
func resolveTitle(runtimeDir string) string {
	if data, err := os.ReadFile(filepath.Join(runtimeDir, "app-title.txt")); err == nil {
		// 先去掉 UTF-8 BOM：PowerShell 的 Set-Content -Encoding UTF8 会写入
		// EF BB BF，留着会让窗口标题开头出现一个不可见的怪字符。
		text := strings.TrimPrefix(string(data), "\ufeff")
		if text = strings.TrimSpace(text); text != "" {
			return text
		}
	}
	return appTitle
}

// resolveAutoPanelExpr 读 payload 里的 app-auto-panel.txt，让页面加载后
// 自动执行的 JS 表达式（如点击侧栏目标面板）不必塞进 ldflags —— 表达式
// 几乎必然含空格，而 ldflags 的值会被 go 按空格再切一次。
func resolveAutoPanelExpr(runtimeDir string) string {
	if data, err := os.ReadFile(filepath.Join(runtimeDir, "app-auto-panel.txt")); err == nil {
		if text := strings.TrimSpace(string(data)); text != "" {
			return text
		}
	}
	return autoPanelExpr
}

func main() {
	// GUI 子系统拿不到 stdout：日志一律落盘，崩了也查得到。
	exePath, err := os.Executable()
	if err != nil {
		fatalBox("无法定位自身路径：%v", err)
	}
	exePath, _ = filepath.Abs(exePath)
	exeDir := filepath.Dir(exePath)

	home := filepath.Join(exeDir, "data")
	_ = os.MkdirAll(home, 0o755)
	logger := newFileLogger(filepath.Join(home, "launcher.log"))
	defer logger.Close()

	runtimeDir := filepath.Join(exeDir, "runtime")
	if err := ensureRuntime(exePath, runtimeDir, logger); err != nil {
		fatalBox("解包运行时失败：%v\n详见 %s", err, logger.Path())
	}

	port := envOr("PORT", defaultPort)
	host := envOr("HOST", bindHost)
	fallbackUrl := fmt.Sprintf("http://%s:%s%s", shownHost(host), port, appPath)
	if !isLoopbackHost(host) {
		logger.Printf("WARNING: listening on %s (not loopback) - reachable from the LAN; use a strong admin key", host)
	}

	var child *exec.Cmd
	childDone := make(chan struct{})
	// cmd.Wait 只能调用一次：后台 goroutine 负责回收，关闭流程只等这个 channel。
	var childExitOnce sync.Once

	if !portBusy(port) {
		child = startServer(runtimeDir, home, logger, map[string]string{
			"HOST": host,
			"PORT": port,
		})
		if child == nil {
			fatalBox("启动内置服务失败，详见 %s", logger.Path())
		}
		go func() {
			err := child.Wait()
			logger.Printf("child exited: %v", err)
			childExitOnce.Do(func() { close(childDone) })
		}()
	} else {
		// 端口已有监听：可能是本程序开着另一个窗口，直接复用。
		logger.Printf("port %s busy, reuse existing service", port)
		close(childDone)
	}

	waitForPort(port, 60*time.Second, logger, childDone)

	// 宿主打印的地址常带一次性 token（裸地址会被 401 拒绝），优先从服务日志解析。
	url := resolveUiUrl(logger, home, fallbackUrl)

	w := webview2.NewWithOptions(webview2.WebViewOptions{
		AutoFocus: true,
		WindowOptions: webview2.WindowOptions{
			Title:  resolveTitle(runtimeDir),
			Width:  1060,
			Height: 760,
			Center: true,
		},
	})
	if w == nil {
		stopServer(child, childDone, logger)
		fatalBox("无法创建窗口：未安装 Microsoft Edge WebView2 运行时。\n请安装后重试：https://developer.microsoft.com/microsoft-edge/webview2/")
	}

	// 与 assets/ui/app-shell.html 的排版基准一致：低于这个尺寸侧栏和顶栏会挤。
	w.SetSize(960, 640, webview2.HintMin)
	w.Navigate(url)

	// 页面加载后自动进入目标面板（如 Jet Hub），跳过宿主默认首页。
	// 宿主 SPA 首屏是聊天界面，插件面板在侧栏里 —— 不点一下用户看到的
	// 就是「不相关」的聊天页。轮询重试：SPA 首屏渲染 + 插件槽位注册
	// 都是异步的，固定延时不可靠。
	if autoPanelExpr := resolveAutoPanelExpr(runtimeDir); autoPanelExpr != "" {
		go func() {
			for i := 0; i < 20; i++ {
				time.Sleep(500 * time.Millisecond)
				w.Eval(autoPanelExpr)
			}
		}()
	}

	go func() {
		select {
		case <-childDone:
			// 后端自己死了，窗口留着没意义。
			time.Sleep(300 * time.Millisecond)
			w.Terminate()
		}
	}()
	w.Run()

	logger.Printf("window closed, shutting down")
	w.Destroy()
	stopServer(child, childDone, logger)
}

// startServer 起内嵌 node 子进程，stdout/stderr 落 data\server.log。
func startServer(runtimeDir, home string, logger *fileLogger, extra map[string]string) *exec.Cmd {
	entry := filepath.Join(runtimeDir, filepath.FromSlash(nodeEntry))
	if _, err := os.Stat(entry); err != nil {
		logger.Printf("missing entry %s: %v", entry, err)
		return nil
	}

	env := os.Environ()
	env = append(env, "NODE_ENV=production")
	for key, value := range extra {
		env = append(env, key+"="+value)
	}
	// 通用透传：形如 "K1=V1;K2=V2"；值里的 %RUNTIME% 替换成解包目录，
	// 让「指向 runtime 内子目录」的环境变量（如 DSH_HOME）不必写死绝对路径。
	// %DATA% 替换成 exe 同目录的 data\（状态目录），数据不进解包目录。
	for _, pair := range strings.Split(extraEnv, ";") {
		if pair = strings.TrimSpace(pair); pair != "" {
			pair = strings.ReplaceAll(pair, "%RUNTIME%", runtimeDir)
			pair = strings.ReplaceAll(pair, "%DATA%", home)
			env = append(env, pair)
		}
	}

	args := []string{entry}
	if nodeArgs := resolveNodeArgs(runtimeDir); strings.TrimSpace(nodeArgs) != "" {
		args = append(args, strings.Fields(nodeArgs)...)
	}
	cmd := exec.Command(filepath.Join(runtimeDir, "node.exe"), args...)
	cmd.Dir = runtimeDir
	cmd.Env = env
	// HideWindow：GUI 程序拉起控制台程序默认会闪黑窗。
	// CREATE_NEW_PROCESS_GROUP：让 node 独立成进程组，这样能只对「它」发
	//   CTRL_BREAK，而不会连带打断自己。
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: createNewProcessGroup,
	}

	if handle, err := os.OpenFile(filepath.Join(home, "server.log"), os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o644); err == nil {
		cmd.Stdout = handle
		cmd.Stderr = handle
	}

	if err := cmd.Start(); err != nil {
		logger.Printf("child start failed: %v", err)
		return nil
	}
	logger.Printf("child started pid=%d", cmd.Process.Pid)
	return cmd
}

// stopServer 先礼后兵：先发 CTRL_BREAK 让 node 自己收尾（关 HTTP server、
// 清定时器、回收子进程），等不到再强杀。
//
// 为什么不用 os.Interrupt：Windows 上 Process.Signal(os.Interrupt) 恒返回
// "not supported"，等于什么都没发，只能干等到超时后 Kill —— 那样每次关窗都会
// 留下孤儿 chromium（数百 MB）与挂住的 socket。
func stopServer(cmd *exec.Cmd, done <-chan struct{}, logger *fileLogger) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	select {
	case <-done:
		logger.Printf("child already exited")
		return
	default:
	}

	if err := sendCtrlBreak(cmd.Process.Pid); err != nil {
		logger.Printf("ctrl-break failed (%v), will kill after timeout", err)
	} else {
		logger.Printf("sent ctrl-break to child")
	}

	select {
	case <-done:
		logger.Printf("child exited gracefully")
	case <-time.After(15 * time.Second):
		logger.Printf("child did not exit in 15s, killing")
		_ = cmd.Process.Kill()
	}
}

// sendCtrlBreak 向目标进程组发 CTRL_BREAK_EVENT。
//
// GenerateConsoleCtrlEvent 只对「与调用方同处一个控制台」的进程组有效，而 GUI
// 进程本身没有控制台，所以先 AttachConsole 到目标（node 是控制台程序，会建一个
// 隐藏控制台），发完立刻 FreeConsole 脱离。
//
// 组号必须显式传目标的 PID（CREATE_NEW_PROCESS_GROUP 下组 ID 即 PID）。传 0 表示
// 「本控制台内所有进程组」，会把刚 attach 上来的自己一起打断 —— GUI 进程收到
// CTRL_BREAK 默认直接终止，日志都来不及写。
func sendCtrlBreak(pid int) error {
	const ctrlBreakEvent = 1

	kernel32 := syscall.NewLazyDLL("kernel32.dll")
	attachConsole := kernel32.NewProc("AttachConsole")
	freeConsole := kernel32.NewProc("FreeConsole")
	generateEvent := kernel32.NewProc("GenerateConsoleCtrlEvent")

	// 本进程若已附着某控制台，先脱离，避免事件发错组。
	_, _, _ = freeConsole.Call()

	if ret, _, err := attachConsole.Call(uintptr(pid)); ret == 0 {
		return fmt.Errorf("AttachConsole(%d): %v", pid, err)
	}
	defer freeConsole.Call()

	if ret, _, callErr := generateEvent.Call(ctrlBreakEvent, uintptr(pid)); ret == 0 {
		return fmt.Errorf("GenerateConsoleCtrlEvent(%d): %v", pid, callErr)
	}
	return nil
}

// payloadWindow 返回 payload.zip 在 exe 文件中的起点与长度。
func payloadWindow(exePath string) (int64, int64, error) {
	file, err := os.Open(exePath)
	if err != nil {
		return 0, 0, err
	}
	defer file.Close()

	info, err := file.Stat()
	if err != nil {
		return 0, 0, err
	}
	size := info.Size()
	if size < trailerSize {
		return 0, 0, errors.New("文件过小，不是完整的单文件程序")
	}

	trailer := make([]byte, trailerSize)
	if _, err := file.ReadAt(trailer, size-trailerSize); err != nil {
		return 0, 0, err
	}
	if string(trailer[:16]) != string(trailerMagic[:]) {
		return 0, 0, errors.New("缺少 payload 尾标记（exe 未与 payload 拼装？）")
	}
	offset := int64(binary.LittleEndian.Uint64(trailer[16:]))
	if offset <= 0 || offset >= size-trailerSize {
		return 0, 0, errors.New("payload 偏移非法")
	}
	return offset, size - trailerSize - offset, nil
}

func ensureRuntime(exePath, dir string, logger *fileLogger) error {
	marker := filepath.Join(dir, ".payload-version")
	if data, err := os.ReadFile(marker); err == nil && strings.TrimSpace(string(data)) == payloadVersion {
		return nil
	}

	offset, length, err := payloadWindow(exePath)
	if err != nil {
		return err
	}

	logger.Printf("extracting runtime (version %s)", payloadVersion)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	if err := extractPayload(exePath, offset, length, dir, logger); err != nil {
		return err
	}
	return os.WriteFile(marker, []byte(payloadVersion), 0o644)
}

// offsetReaderAt 把「整个 exe」的读取窗口限制在 payload 区间内。
type offsetReaderAt struct {
	file   *os.File
	offset int64
}

func (reader offsetReaderAt) ReadAt(p []byte, off int64) (int, error) {
	return reader.file.ReadAt(p, off+reader.offset)
}

func extractPayload(exePath string, offset, length int64, target string, logger *fileLogger) error {
	file, err := os.Open(exePath)
	if err != nil {
		return err
	}
	defer file.Close()

	archive, err := zip.NewReader(offsetReaderAt{file: file, offset: offset}, length)
	if err != nil {
		return fmt.Errorf("payload 不是合法 zip：%w", err)
	}

	total := len(archive.File)
	cleanTarget := filepath.Clean(target)
	for index, entry := range archive.File {
		path := filepath.Join(target, filepath.FromSlash(entry.Name))
		// 防 zip-slip：条目名不得越出目标目录。
		if path != cleanTarget && !strings.HasPrefix(path, cleanTarget+string(os.PathSeparator)) {
			return fmt.Errorf("压缩包路径越界：%s", entry.Name)
		}
		if entry.FileInfo().IsDir() {
			if err := os.MkdirAll(path, 0o755); err != nil {
				return err
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			return err
		}
		if err := writeEntry(entry, path); err != nil {
			return err
		}
		if (index+1)%1000 == 0 {
			logger.Printf("extracted %d/%d", index+1, total)
		}
	}
	logger.Printf("extracted %d entries", total)
	return nil
}

func writeEntry(entry *zip.File, path string) error {
	source, err := entry.Open()
	if err != nil {
		return err
	}
	defer source.Close()
	destination, err := os.OpenFile(path, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	defer destination.Close()
	_, err = io.Copy(destination, source)
	return err
}

// resolveUiUrl 从服务日志里取宿主打印的完整地址（可能带一次性 token，
// 裸地址会被 401 拒绝）；超时仍解析不到就退回裸地址。
// 日志由 startServer 重定向到 data\server.log，端口可连后通常已落盘。
func resolveUiUrl(logger *fileLogger, home, fallback string) string {
	logPath := filepath.Join(home, "server.log")
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		if data, err := os.ReadFile(logPath); err == nil {
			for _, line := range strings.Split(string(data), "\n") {
				if idx := strings.Index(line, "http://"); idx >= 0 {
					if url := strings.TrimSpace(line[idx:]); url != "" {
						logger.Printf("ui url from server.log: %s", url)
						return url
					}
				}
			}
		}
		time.Sleep(500 * time.Millisecond)
	}
	logger.Printf("ui url not found in server.log, fallback to %s", fallback)
	return fallback
}

// waitForPort 轮询到端口可连为止，避免窗口导航到还没起来的服务。
// 子进程提前退出时立刻返回，不要傻等到超时。
func waitForPort(port string, timeout time.Duration, logger *fileLogger, childDone <-chan struct{}) bool {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if portBusy(port) {
			logger.Printf("service reachable on %s", port)
			return true
		}
		select {
		case <-childDone:
			logger.Printf("child exited before service became reachable")
			return false
		case <-time.After(400 * time.Millisecond):
		}
	}
	logger.Printf("timeout waiting for port %s", port)
	return false
}

func portBusy(port string) bool {
	conn, err := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", port), 700*time.Millisecond)
	if err != nil {
		return false
	}
	_ = conn.Close()
	return true
}

func shownHost(host string) string {
	if host == "" || host == "0.0.0.0" || host == "::" {
		return "127.0.0.1"
	}
	return host
}

// isLoopbackHost 判断监听地址是否只在回环上（用于决定要不要打暴露警告）。
// 判据刻意宽松地**偏向“非回环”**：认不出来就当已暴露，宁可多提示一次。
func isLoopbackHost(host string) bool {
	value := strings.TrimSpace(strings.ToLower(host))
	if value == "" {
		return true
	}
	if value == "localhost" || strings.HasSuffix(value, ".localhost") {
		return true
	}
	// 剥掉可能带上的方括号与端口（`[::1]:8080` / `127.0.0.1:8080`）。
	if open := strings.Index(value, "["); open >= 0 {
		if close := strings.Index(value, "]"); close > open {
			value = value[open+1 : close]
		}
	} else if colon := strings.LastIndex(value, ":"); colon > 0 && !strings.Contains(value[:colon], ":") {
		value = value[:colon]
	}
	if value == "::1" || value == "0:0:0:0:0:0:0:1" || value == "::ffff:127.0.0.1" {
		return true
	}
	parts := strings.Split(value, ".")
	if len(parts) == 4 && parts[0] == "127" {
		return true
	}
	return false
}

func envOr(key, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(key)); value != "" {
		return value
	}
	return fallback
}

// fatalBox 弹一个阻塞的消息框 —— GUI 程序没有控制台，报错只能这样给用户看。
func fatalBox(format string, args ...any) {
	text := fmt.Sprintf(format, args...)
	title, _ := syscall.UTF16PtrFromString(appTitle)
	body, _ := syscall.UTF16PtrFromString(text)
	user32 := syscall.NewLazyDLL("user32.dll")
	messageBox := user32.NewProc("MessageBoxW")
	// MB_OK | MB_ICONERROR
	_, _, _ = messageBox.Call(0, uintptr(unsafe.Pointer(body)), uintptr(unsafe.Pointer(title)), 0x00000010)
	os.Exit(1)
}

// fileLogger 极简日志：GUI 下没有 stdout，出问题只能靠这个文件。
type fileLogger struct {
	mu     sync.Mutex
	file   *os.File
	path   string
	closed bool
}

func newFileLogger(path string) *fileLogger {
	logger := &fileLogger{path: path}
	if handle, err := os.OpenFile(path, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o644); err == nil {
		logger.file = handle
	}
	return logger
}

func (logger *fileLogger) Path() string { return logger.path }

func (logger *fileLogger) Printf(format string, args ...any) {
	logger.mu.Lock()
	defer logger.mu.Unlock()
	if logger.file == nil || logger.closed {
		return
	}
	_, _ = fmt.Fprintf(logger.file, "%s %s\n", time.Now().Format("2006-01-02 15:04:05"), fmt.Sprintf(format, args...))
}

func (logger *fileLogger) Close() {
	logger.mu.Lock()
	defer logger.mu.Unlock()
	if logger.file != nil && !logger.closed {
		logger.closed = true
		_ = logger.file.Close()
	}
}
