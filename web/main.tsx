import { createRoot } from "react-dom/client"
import { BrowserRouter } from "react-router-dom"

import App from "./App"
import { AuthGate } from "./components/AuthGate"
import { registerModule } from "./api/module-loader"
import { installOAuthRelay } from "./utils/oauth-relay"
import "./App.less"

/**
 * 所有 bundle（上游 jet-hub 与插件面板）都会调用这个垫片。
 *
 * 两件事**必须同时做**：
 * 1. `registerModule` —— 按 id 收进注册表，插件面板据此取 factory；
 * 2. 写 `__JET_HUB_ROW__` —— 现有渠道管理页仍从这里读上游那一行，
 *    漏掉会直接白屏（这是唯一不能回归的点）。
 */
;(window as any).__ModuleLoader__ = {
  load: (row: any) => {
    ;(window as any).__JET_HUB_ROW__ = row
    registerModule(row)
  },
}

// 尽早安装 OAuth 中继：改写 window.open 与页面上的 loopback 链接，远程部署时回调不再打不开。
installOAuthRelay()

const el = document.getElementById("c2a-root")
if (!el) {
  console.error("[admin] 找不到 #c2a-root")
} else {
  // 先渲染登录门，再加载上游界面：上游 bundle 失败不影响登录。
  createRoot(el).render(
    <BrowserRouter basename="/admin">
      <AuthGate>
        <App />
      </AuthGate>
    </BrowserRouter>,
  )
}
