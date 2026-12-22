# codearts2api

把 [`dsh-providers-hub`](https://github.com/iJetLi/dsh-providers-hub) 的
**Jet Hub 多渠道账号管理**与**本机 OpenAI 网关**搬到独立后端运行，**不依赖 DSH 宿主**，
面向自建服务与容器部署。

它不 fork 上游代码，而是直接把上游的插件装载起来 —— 所以**渠道、模型、协议、界面
都跟着上游走**，本项目自己只负责鉴权、状态隔离与对外接口。在此之上另有**自带业务层**
的平行渠道（`astudio2/`、`lingxi/`、`kuku/`、`dumate/`，以及 `KroWorkcn/`、`KroWork/`、
`KBot/`、`QuWork2/`），不依赖上游插件网关，见下文
[「平行渠道」](#平行渠道astudio2-lingxi-kuku-与-dumate)一节。

<img width="1277" height="919" alt="总览界面" src="https://github.com/user-attachments/assets/b3fc1739-37b5-43b1-a927-78c4b706fec7" />

<img width="1920" height="1031" alt="Jet Hub 管理界面（上游设置页原样复用）" src="https://github.com/user-attachments/assets/0fc7e323-2830-49e0-898f-88e28c631a71" />

## 使用方法

### Docker 部署

推荐用镜像跑。`CODEARTS2API_HOME=/data` 已由镜像设好并声明为 `VOLUME`，**不挂卷则容器
重建后账号会丢**。

```bash
docker pull ghcr.io/zhuweiyou/codearts2api:latest
docker run -d --name codearts2api \
  -p 8080:8080 \
  -v codearts2api-data:/data \
  ghcr.io/zhuweiyou/codearts2api:latest
```

也可以在仓库根目录自行构建：`docker build -t codearts2api .`，再把上面的镜像名换成
`codearts2api` 运行。

首次启动会在 `/data/admin-key` 生成管理密钥，用它登录后台：

```bash
docker exec codearts2api cat /data/admin-key
```

打开 `http://<主机>:8080/admin` 进入。管理接口自带鉴权，`-p 8080:8080` 不会把后台直接
暴露给公网；公网部署仍需自行终结 TLS（见 [`AGENTS.md`](AGENTS.md)）。

### 容器里跑浏览器链路（豆包扫码登录 / 每日签到 / zcode captcha）

官方镜像**不含浏览器**（只为网关用法优化体积与冷启动），所以依赖浏览器产出的渠道
（豆包扫码登录、豆包签到、zcode captcha、百智云 / magicrew / marvis / monkeycode 网页
登录）在默认镜像里**必然失败**。这不是配置问题，是三条环境事实叠加：

1. 镜像里没有 chromium ⇒ 上游报「未找到 Chromium」；
2. 镜像默认以 **root** 运行 ⇒ 即使装上 chromium，它也会以
   `Running as root without --no-sandbox is not supported` 立刻退出；
3. 豆包登录是 **headful**（页面上弹二维码）⇒ 容器里没有 X server，
   报 `Missing X server or $DISPLAY`；另外 Docker 默认 `/dev/shm` 只有 64MB，
   渲染进程会崩 tab。

为此仓库提供一份**可选的浏览器镜像** `Dockerfile.browser`，在官方镜像上补
chromium + 中文字体 + Xvfb，并用一个包装器按运行时判据补
`--no-sandbox` / `--disable-dev-shm-usage`：

```bash
# 从官方镜像派生（会拉 ghcr.io/zhuweiyou/codearts2api:latest）
docker build -f Dockerfile.browser -t codearts2api:browser .

# 也可以在本地构建的基础镜像上派生
# docker build -f Dockerfile.browser --build-arg BASE=codearts2api -t codearts2api:browser .

docker run -d --name codearts2api \
  -p 8080:8080 -p 5900:5900 \
  -v codearts2api-data:/data \
  -e C2A_VNC=1 \
  codearts2api:browser
```

`-e C2A_VNC=1` 会在 5900 起一个 x11vnc，用任意 VNC 客户端连上去**就能看见那个登录
窗口**（点「+ 新建账号」后弹出的豆包二维码在虚拟屏上）。不设这个变量时窗口仍然存在
（在 Xvfb 里），只是看不到。

⚠️ **安全**：x11vnc 这里不设密码，只适用于可信内网。暴露到公网请自行加
`-rfbauth`，或把端口藏在反向代理 + 鉴权后面。

⚠️ **代价**：浏览器版镜像大约多 300MB；每个账号的浏览器进程约 200–400MB 内存，
豆包签到按账号串行执行（不会并发起 N 个）。

### 本机直跑

**要求**：Node.js `^22.19.0 || ^24.11.0 || >=26.0.0`（建议 24 LTS ≥24.11），包管理器用 **pnpm 11**
（`corepack enable` 即可；项目已含 `pnpm-lock.yaml`）。

```bash
pnpm install
pnpm run build   # 前端(dist/) + 后端(dist-server/) 一起构建
pnpm start       # 运行后端编译产物 dist-server/index.js
```

启动后打开 <http://127.0.0.1:8080/admin>。首次启动会在日志里打印一次管理密钥
（默认状态目录 `~/.codearts2api`，可用 `CODEARTS2API_HOME` 指定），用它在登录页进入后台。

### 网络与代理（三级代理：账号 > 渠道 > 全局）

针对 NAS Docker 等容器部署场景，本服务支持**按全局 / 渠道 / 账号三级配置并隔离连接池**：可以让 `gemini` 等境外渠道的登录授权、OAuth 换取/刷新 token、配额查询与模型推理全链路走代理，同时让 `codearts`、`doubao` 等国内渠道保持固定直连、互不干扰。服务**严禁也不读取**容器级 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY` / `NODE_USE_ENV_PROXY`。

- **三级继承与默认值**：`账号级 > 渠道级 > 全局级`。全局级默认为空（即默认直连）；渠道级与账号级默认留空并跟随上级配置，全空时直连；任意一级填 `direct`（不区分大小写）可强制直连并忽略上级配置。
- **推荐方式一：在 `/admin` 管理面板可视化配置（改完即时生效，无需重启，且优先于文件/环境变量）**：
  - **全局级（渠道管理 → 设置 → 网络与代理）**：填写全局代理 URL 与 `noProxy` 直连例外，支持「设为直连」「清空」与「测试连接」；保存时弹出影响面确认弹窗，提供 **「保存（仅应用到未配置项）」**（保留渠道/账号独立覆盖）与 **「保存并覆盖全部配置」**（原子覆盖面板、文件及环境变量层的渠道与账号覆盖并统一跟随本次全局设置）。
  - **渠道级（海外渠道页头「渠道代理」）**：支持本地端口预设 / HTTP(S) / SOCKS5，「测试当前连接」（未编辑时实测当前生效链路）与草稿「测试连接」、「强制直连」和「清除渠道覆盖」。
  - **账号级（账号卡片「代理」按钮）**：按账号单独覆盖出口或强制直连，修改后立即热更新（旧连接池等待在途请求/SSE 流自然排空并关闭，仅在宿主关闭/销毁或临时探测时设有限兜底超时）。
  - **状态与层级徽标**：总览页顶部会在启用全局代理时提示当前全局代理状态并可一键跳转至设置弹窗（直接访问 `/settings` 也会自动跳转到 `/channels?openSettings=network`）；渠道管理侧栏标签与账号卡片会实时标注当前代理连接模式及层级（`全局` / `渠道` / `直连`、`账号代理` / `渠道代理` / `全局代理` 等）。
- **方式二：挂载 `/data/network.yaml`（修改后执行 `docker compose restart` 生效）**：

```yaml
defaults:
  noProxy:
    - 127.0.0.1
    - localhost
    - 192.168.0.0/16
    - 10.0.0.0/8
    - .lan
  connectTimeoutMs: 15000
  tlsHandshakeTimeoutMs: 15000
  keepAliveTimeoutMs: 30000
  maxConnections: 32

channels:
  gemini:
    proxy: http://172.17.0.1:7890   # 支持 http / https / socks5 / socks5h
  workbuddy:
    proxy: http://172.16.0.10:7897  # 按需为海外渠道单独指定代理
  # codearts / doubao / qodercn / monkeycode / minimax 等国内渠道固定直连，误配会在启动时打印 WARN 并忽略
```

- **方式三：环境变量配置**（`C2A_NETWORK_CONFIG`、`C2A_PROXY_DEFAULT`、`C2A_PROXY_GEMINI`、`C2A_NO_PROXY`、`C2A_HTTP_CONNECT_TIMEOUT_MS` 等；env 会覆盖同名 YAML 字段，但面板内保存的值优先级最高）。
- **支持范围说明**：本期支持代理的海外渠道为 `gemini`、`opencode`、`minimaxintl`、`qoder`、`monkeycodeintl`、`workbuddy`、`agnescodeintl`、`todayintl`、`magicrewintl`；国内渠道（`codearts`、`doubao`、`qodercn`、`monkeycode`、`minimax`、`buddy`、`agnescode`、`today`、`magicrew` 等）及未改造冷门渠道保持固定直连且不会继承全局配置。其中账号级面板「代理」按钮目前仅覆盖 `gemini`、`opencode`、`qoder`、`minimaxintl` 4 个渠道，其余支持渠道可通过 `network.yaml` / `C2A_PROXY_<CH>_ACCOUNT_<ID>` 配置。
- **MonkeyCode 迁移提示（重要）**：旧版 `monkeycode` / `monkeycodeintl` 曾读取进程环境变量 `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`，现已彻底移除且国内版 `monkeycode` 固定直连；如需为国际版配代理，请改用管理面板、`/data/network.yaml` 的 `channels.monkeycodeintl.proxy` 或 `C2A_PROXY_MONKEYCODEINTL`。
- **启动行为与自测**：启动期仅做 YAML/URL/CIDR 格式校验（fail-fast，报错文案不回显原始代理输入并做凭据脱敏），不做代理连通性探测。部署后除面板内「测试连接」外，也可通过 `/api/jet-hub` 调用 `network.settings.*` 或 `network.probeExit`（探测目标固定为 `https://api.ipify.org?format=json`，禁止外部传 URL）核对出口 IP。

#### Docker 容器内配置代理注意事项（重点）

1. **不要在 bridge 容器内填写 `127.0.0.1` 或 `localhost`**：Docker 桥接模式下容器内的 `127.0.0.1` 指向容器自身，即使宿主机已启动 Clash / v2rayN 也会连接失败。请改填：
   - Docker 默认网桥的宿主机网关（Linux/NAS 常见为 `http://172.17.0.1:<代理端口>`）；或
   - 在 `docker-compose.yml` 添加 `extra_hosts: ["host.docker.internal:host-gateway"]` 后填写 `http://host.docker.internal:<代理端口>`；或
   - 局域网中独立旁路由 / 代理机的内网 IP（如 `http://192.168.1.10:7897`）。
2. **开启代理客户端「允许局域网连接」并放行防火墙**：宿主机上的 Clash / mihomo / v2rayN 必须开启 `allow-lan: true`，且宿主机系统防火墙需放行对应代理端口对 Docker 网段（如 `172.17.0.0/16`）的入站连接。
3. **群晖 / NAS 等开启 Open vSwitch（虚拟交换机）的注意点**：在部分 NAS 主机上，bridge 容器直接访问宿主机自身的局域网 IP 可能被虚拟交换机丢包或拦截；若遇到直连宿主机 LAN IP 超时，请优先改用 Docker 桥接网关（例如 `http://172.17.0.1:7890`）或在 Compose 中显式映射 `host.docker.internal:host-gateway`。
4. **切勿依赖容器全局 `HTTP_PROXY` / `HTTPS_PROXY`**：镜像会刻意忽略这组全局环境变量，避免把国内直连渠道一起拖入代理；请在面板「设置 → 网络与代理」、`/data/network.yaml` 或 `C2A_PROXY_*` 中配置。
5. **三种配置方式的生效时机不同**：
   - **Web 管理面板**（推荐）：保存后**立即热生效**，无需重启容器；
   - **`/data/network.yaml`**：修改后执行 `docker compose restart` 重启生效；
   - **`C2A_*` 环境变量 / Compose `.env`**：必须执行 `docker compose up -d` 重建容器才会重新读取（`restart` 不会刷新 env）。
6. **端口与 DNS 选择建议**：Clash / mihomo 推荐优先使用 Mixed 混合端口（HTTP/SOCKS 通用）；若使用 SOCKS5 代理，建议填写 `socks5h://` 让代理端完成域名解析，避免容器内部 DNS 污染；配置完成后请直接在面板点击「测试连接」确认实际出口 IP 与延迟。

### 管理界面

`/admin`（登录后）顶栏是四个一级页面：

- **总览**（默认首页）：网关状态、网络代理生效提示条、今日用量、近 14 日趋势、渠道账号与余额、积分收支、
  模型分布、自动签到；
- **渠道管理**：上游 Jet Hub 设置页 —— 左侧为各渠道（海外渠道实时展示 `全局` / `渠道` / `直连` 徽标），页头「网关」按钮可查看
  对外地址、复制 API Key 与模型清单，海外渠道可点击「渠道代理」独立配置出网方式，底部「设置 → 网络与代理」可管理全局代理与 `noProxy`（访问 `/settings` 会自动跳转至此弹窗）；
- **调用方**：多把 Key 与分组授权（见下）；
- **插件市场**：浏览插件索引并安装 / 启停 / 卸载（见下）。

顶栏右侧还有 **「回调修复」**（远程部署时第三方登录跳回 `127.0.0.1` 打不开，可让服务器
本机重放）与**主题切换**（跟随系统 / 浅色 / 深色）。

### 插件市场

「插件市场」页把第三方插件装进本程序并**在本宿主内跑起来**：市场里点「安装」→ 确认框列出
将下载的包与目标目录 → 装完自动启用；带 Web 面板的插件可直接点「面板」在后台内打开抽屉。

- **索引源**：默认一个内置社区源（`plugin-market.json` 里 `builtin: true`），可再加任意
  `index.json` URL、可禁用内置源、可删除自定义源；每个源最近一次的错误（HTTP 状态 + 原因）
  直接显示在「索引源」页里；
- **安装目录**：`<home>/plugins/<slug>/`，`slug` 由包名规范化（`@scope/name` → `scope__name`）；
  **卸载 = 移入 `<home>/plugins/.trash/<slug>-<时间戳>/`**，不做物理删除；
- **安装器**：spawn 随程序分发的 pnpm（`vendor/pnpm`；打包后在 `node_modules/pnpm`），
  可用 `CODEARTS2API_PNPM_BIN` 覆盖；
- **出网代理**：页头「代理」按钮可单独给插件市场配代理（见下），**索引拉取与插件安装都走它**；
- **运行时隔离**：每个插件一个独立 cordis `Context`，「停用」= dispose 它自己的 fiber，
  一个插件装载失败只会在它那一行显示错误与详情，不影响其它插件和后台本身。

#### 插件市场的代理设置

市场是唯一需要主动出网下载的功能，所以代理入口就放在它的页头（右侧「代理：直连 / 已启用」按钮）：

- 打开即探测 **Windows 系统代理**与本地常见端口（`7897` / `7890` / `1080` / `10808` / `8080` / `10809`），
  探到的直接列出来点选，不用去翻代理软件；
- **支持只填端口**：输入 `7897` 等价于 `http://127.0.0.1:7897`（弹窗会显示最终地址后再保存）；
  也支持 `http://` / `https://` / `socks5://` / `socks5h://` 与带认证的写法；
- **先测后存**：「测试当前连接」会真的经该代理请求一次 registry，能发现「端口开着但上游不通」；
- 生效范围是**整个插件市场**：索引拉取（`fetchViaProxy`）与 pnpm 安装（`npm_config_proxy`）
  统一用它，**不读也不改**渠道级代理配置；
- 优先级：**本页设置 > `HTTPS_PROXY` / `HTTP_PROXY` 环境变量 > 直连**；「清除设置」即回到跟随
  环境变量的默认行为。设置保存在 `<home>/plugin-market.json` 的 `proxy` 字段。

> ⚠️ 插件代码在页面上下文与 Node 进程内**等同本机可信代码**。市场只提供「可控的安装与
> 可见的状态」，**不是沙箱** —— 不要装来源不明的索引。
>
> 无内置 pnpm 时（如自行裁剪了 `vendor/`）安装会明确报「本程序未内置 pnpm」，不会静默失败。
### 多把调用方 Key（分组授权）

默认只有一把网关 Key。要「按人发 Key、按人限模型、按人看用量」时，用顶栏「调用方」页：

- **一把 Key 一个人**，可单独停用 / 删除；
- **分组决定能调哪些模型**（白名单）；
- **用量按人按模型记账**，只记元数据，不落 prompt / 回复正文。

在「分组」页建分组、勾白名单，在「Key」页新建并发给对方（明文只显示一次）。
`<home>/caller-keys.json` 不存在时该功能不生效，删掉即回滚。

## API

### HTTP 接口

| 路径                                                                | 说明                                             |
| ------------------------------------------------------------------- | ------------------------------------------------ |
| `GET /admin`                                                        | 管理界面（登录页 → 默认「总览」；渠道页复用上游 Jet Hub） |
| `POST /api/jet-hub`                                                 | Jet Hub 管理 RPC（上游实现原样透传，需管理密钥） |
| `GET /v1/models`、`POST /v1/chat/completions`、`POST /v1/responses` | OpenAI 兼容接口（上游网关，需网关 Key）          |
| `GET /healthz`                                                      | 健康检查（不含密钥，可给监控用）                 |

### 鉴权

两把钥匙，别混用：

| 密钥         | 位置                            | 给谁       | 权限                             |
| ------------ | ------------------------------- | ---------- | -------------------------------- |
| **管理密钥** | `<home>/admin-key`              | 只有你自己 | 进后台、改配置、导出全部账号凭据 |
| **网关 Key** | `<home>/openai-gateway/api-key` | 调用方     | 只能调 `/v1/*` 推理接口          |

脚本 / curl 直接带 `Authorization: Bearer <admin-key>` 访问 `/api/jet-hub`。

### OpenAI 兼容接口

登录 `/admin` → 页头「网关」按钮 → 拿实际地址、API Key 与模型清单。客户端把 `base_url`
指向网关、`api_key` 填网关 Key。模型 ID 形如 `provider/模型名`（如
`codearts/deepseek-v4.1-flash`），**必须带渠道前缀**，可用模型以 `GET /v1/models` 为准。
支持 SSE 流式与 base64 内联图片输入。

### 平行渠道：`astudio2/`、`lingxi/`、`kuku/` 与 `dumate/`

「平行渠道」是在上游 Jet Hub 之外、由本仓库**自带业务层**的渠道：它不走上游插件网关，
而是把 `/v1/chat/completions` 里 `model` 以特定前缀（如 `astudio2/`）开头的请求**分流到
本仓库自己的网关**，其余请求仍反代 8326。当前有 `astudio2`、`lingxi`、`kuku`、`dumate`
四个平行渠道，模型 ID 形如 `astudio2/<slug>`、`lingxi/<slug>`、`kuku/<slug>`、
`dumate/<slug>`（如 `lingxi/glm-5.3`、`kuku/auto`、`dumate/deepseek-v41-flash`），同样带
渠道前缀、走 `/v1` 与网关 Key。管理入口在「渠道管理 → 左侧 rail 的『平行渠道』」分组里。

四个渠道正好是**四套可复刻的模板**，新增渠道时按目标上游的复杂度挑一个：

| 模板       | 代表       | 适用上游                                                          | 体量                                  |
| ---------- | ---------- | ----------------------------------------------------------------- | ------------------------------------- |
| 重型业务层 | `astudio2` | 要登录换会话、有积分/权益、模型目录要自己排、请求要修复与降级     | `server/` 4 个子目录 + 7 个领域文件   |
| 轻量翻译层 | `lingxi`   | 一条凭据就能用、上游直接给 SSE 流、只需把它翻成 OpenAI chunk      | `server/` 4 个子目录 + 9 个领域文件   |
| 轻量翻译层 | `kuku`     | 网页端 Cookie 换三件套、每轮新建会话（无服务端上下文）、无原生工具 | `server/` 4 个子目录 + 10 个领域文件  |
| 直通层     | `dumate`   | 上游网关就是标准 OpenAI（聊天/SSE/工具调用都不用改），只需换 token | `server/` 4 个子目录 + 8 个领域文件   |

三者的**对外契约、装配点、备份并入方式完全一致**，只是内部复杂度不同 —— 具体照着抄哪几个
文件，见[开发者：新增平行渠道](#开发者新增平行渠道四套模板)。

#### 新增平行渠道：`KroWorkcn/`、`KroWork/`、`KBot/`、`QuWork2/`

以下 4 个平行渠道参考私服项目 [`luocuiyu/PrivateServe`](https://github.com/luocuiyu/PrivateServe)
的协议实现，管理接口分别为 `/admin/api/kroworkcn`、`/admin/api/krowork`、
`/admin/api/kbot`、`/admin/api/quwork2`，账号池/模型目录/网关分流/备份子结构完全沿用上述契约：

| 模型分组（前缀） | 渠道 | 登录 / 凭据 | 说明 |
| --- | --- | --- | --- |
| `KroWorkcn/` | KroWork 国内版 | 浏览器 OAuth（PKCE，回调 `127.0.0.1:17321/callback`）+ 手动导入 ID Token | 模型目录 `/config/model-map`，支持多账号、每日积分签到 |
| `KroWork/` | KroWork 国际版 | 同上（国际地区） | 模型与积分独立于国内版；设置页支持 HTTP/HTTPS/SOCKS5(5H) 代理（可测试连接、持久化） |
| `KBot/` | 夸克 KBot | 从本机夸克浏览器导入凭据（缺签名材料时自动用夸克内核 CDP 采集），或手动导入 | 请求带夸克签名头；支持额度查询、多账号切换与 OpenAI 工具调用（tools/tool_calls） |
| `QuWork2/` | QuWork | 网页登录（CDP 读取 `quwork-chat-auth`），或手动导入 `llmToken` / `accessToken` | 支持多账号登录/轮换/指定账号、积分查询与每日签到 |

- 每个渠道都支持在管理面板里手动粘贴 JSON 凭据导入、重复登录添加多个账号、指定当前账号、账号启停/改名/删除/刷新/测试、模型可见性开关与备份导出/导入。
- Jet Hub 设置里的「备份 / 导出」会同步写入全部平行渠道子结构（`astudio2`/`lingxi`/`kuku`/`dumate`/`kroworkcn`/`krowork`/`kbot`/`quwork2`），「恢复」时一并按合并/替换导入。
- 带有效期的临时凭据到期后需重新登录；备份文件里的凭据为明文，请按敏感信息保管。
- 渠道管理页左侧「平行渠道」分组里会多出这 4 行；路由页面为 `/kroworkcn`、`/krowork`、`/kbot`、`/quwork2`。

#### astudio2 概览

- **登录**：手机号 + 短信验证码（先 `GET /login/geetest` 取风控参数），也支持导入已有凭据；
- **账号池**：刷新状态、探活（`test`）、签到（`checkin` / `checkin-all`）、领奖（`redeem`）、
  保活（`keepalive`）；
- **模型目录**：从上游拉取后落盘，可逐个隐藏（`PATCH /models/<slug>`）；
- **请求链路**：`server/gateway/select.ts` 选号 → `relay.ts` 转发 → `repair.ts` 修请求体 →
  `sse.ts` 翻译 + `usage.ts` 统计；失败时按 `engine.ts` 的降级策略换号重试；
- **用量与权益**：`GET /benefits/summary`、`GET /usage/summary`、`GET /usage/recent`；
- **前端**：`/astudio2` 页面（账号池 / 模型 / 设置 / 用量）+ 渠道页侧栏 `Astudio2RailGroup`。

#### astudio2 账号的备份与恢复

astudio2 账号跟着**上游「设置 → 备份与恢复」一起走**：备份文件里除了上游各渠道账号，
还多出一段独立的 `astudio2` 子结构（含 astudio2 账号及其凭据）。恢复时同样整体带回，
两种语义与上游一致：

- **恢复（replace）**：用备份快照**整体替换** astudio2 账号池；
- **合并（merge）**：只追加，按 `accountId` 跳过已存在的账号，不删本地账号。

也可以在 astudio2 账号池页面直接操作：

- **「导出」按钮**：单独导出 astudio2 账号整包，落盘为 `astudio2-accounts-<日期>.json`；
- **「导入」按钮**：喂入这份 JSON（也支持直接喂上游备份文件，会自动取其 `.astudio2`
  子结构），弹出确认选择「合并」或「整体替换」。

> ⚠️ **凭据在备份文件里是明文**：astudio2 账号的 token 在磁盘上原本是 AES-256-GCM 密文，
> 但密文的 AAD 绑定了本机 `secret.key` 与账号 id，**换了机器就解不开**。所以备份时会把
> 它们解密成明文放进备份文件（与上游把凭据原文写进备份的口径一致），以便跨机迁移。
> 明文仅存在于这份备份文件里，导入后会用目标机的 `secret.key` 重新加密。因此：
> **备份文件等同于明文凭据，务必当作敏感信息保管**；上游「加密备份」导出时它是随
> 整包一起加密的。

> **参考项目**：本仓库的 astudio2 业务层移植自 `astudio2api`，其致谢的 GitHub 项目如下
> （均为独立实现参考，本项目不复制其代码）：
> - [`Cwentor/dsh-astudio-connect`](https://github.com/Cwentor/dsh-astudio-connect)（MIT）：模型目录、积分、探测、请求修复/降级/诊断的语义参考。
> - [`2951461586/AStudio2API`](https://github.com/2951461586/AStudio2API)（MIT）：独立部署所需的登录、会话、凭据换取与权益协议研究参考。
> - [`ardeyouxipianyi/workbuddy2api-hub`](https://github.com/ardeyouxipianyi/workbuddy2api-hub)：产品形态与交付方式参考。

#### lingxi 概览

灵犀（WPS Lingxi）桌面端协议的移植实现，模型 ID 形如 `lingxi/<slug>`（如
`lingxi/deepseek-v4.1-flash`、`lingxi/glm-5.3`），同样走 `/v1` 与网关 Key。
上游每次对话是**三步**：`cowork/sessions` 建会话 → `credits/runs` 领 run →
`agent-runtime/chat/completions` 拿 SSE。本模块把 SSE 翻译成 OpenAI 的 chunk，
客户端要非流式时再自行聚合。

**账号**：只需要 `wps_sid`。可以只粘裸 sid，也可以粘整段 Cookie
（`wps_sid=…; wpsua=…; csrf=…`，会一并带上）；每行一个、支持批量。导入时会立刻调
余额接口验活，验不过的直接拒收，不会在池子里躺死号。「浏览器登录」会在服务同机拉起
独立 profile 的 Chromium，用 CDP 抓 HttpOnly 的 `wps_sid` 直接入池。

**SSE 翻译**（`server/gateway/translate.ts`）：上游每行**不带 `event:` 名**，正文在
`choices[0].text`、思考在 `choices[0].reasoning_content`，工具调用是**分片增量** ——
首块给 `id`/`name`、`arguments` 为空串，之后每块只带一段 `arguments`。翻译层因此要：

- 省略空的 `id`/`name`：照抄空串会让客户端把首块的函数名覆盖成 `""`；
- 流式按 `index` 原样下发分片，末块 `finish_reason` 写 `tool_calls`；
- 非流式用 `mergeToolDeltas()` 按 `index` 拼参数、`toolCallsFrom()` 出完整的
  `message.tool_calls`，并把 `content` 置 `null`。

**签到与任务**：调用任务中心的 `daily_check_in` 领取，用领取前后的余额差值算出本次所得智点。
设置里可开「每日自动签到」并指定 0–23 时的签到时刻；同一天不会重复签。任务中心只有
「每日签到 + 三个体验任务」，没有接受/进度，只有领取与代跑（`GET /tasks`、`POST /tasks/run`）。

**模型目录**：从 `sessions/plans` 拉取，落盘缓存；拉取失败不清空旧目录。`/v1/models` 里
给标准字段 `context_window`、`max_tokens`、`input`（是否含 `image` 看 `supportsImages`），
`max_output_tokens`、`reasoning_efforts`、`input_modalities` 只作扩展字段。

> ⚠️ **关于扣费**：上游在 `execution_status` 上报 `completed` 时才结算扣智点。
> 本模块默认**不上报**（`reportLifecycle = false`），即只消耗额度不扣智点，但会让 run
> 长期停留在「进行中」。要与真实客户端行为一致，请在设置里打开「上报 run 结算」。

**备份与恢复**：与 astudio2 一致，跟着上游「设置 → 备份与恢复」走，备份文件里多一段
`lingxi` 子结构；`replace` 整体替换、`merge` 按 `uid` 跳过已存在项。账号池页面也有
独立的「导出 / 导入备份」按钮，落盘为 `lingxi-accounts-<日期>.json`。

> ⚠️ 与 astudio2 同样：凭据在备份文件里是明文（AAD 绑本机 `secret.key`，跨机解不开），
> 备份文件请按敏感信息保管。

**管理接口**（`/admin/api/lingxi`，需管理密钥）：

| 分组     | 端点                                                                                                          |
| -------- | ------------------------------------------------------------------------------------------------------------- |
| 账号     | `GET /accounts`、`POST /accounts/import`、`POST /accounts/:id/{refresh,checkin,test}`、`DELETE /accounts/:id` |
| 浏览器   | `POST /accounts/browser/{start,cancel}`、`GET /accounts/browser/poll`                                         |
| 签到任务 | `POST /checkin`、`GET /tasks`、`POST /tasks/run`、`POST /accounts/:id/tasks/{claim,auto}`                     |
| 模型     | `GET /models`、`POST /models/refresh`、`POST /models/visibility`                                              |
| 设置     | `GET /settings`、`PUT /settings`、`GET /endpoint`、`GET /system`                                              |
| 备份     | `GET /export`、`POST /import`                                                                                 |

> **参考项目**：协议实现参考 [`haoxinyu1/lingxi2api-panel`](https://github.com/haoxinyu1/lingxi2api-panel)
> 与 [`ketion/lingxi2api-panel`](https://github.com/ketion/lingxi2api-panel)（独立实现参考，
> 本项目按其协议语义用 TypeScript 重写，不复制其代码）。

#### kuku 概览

酷酷（百度 GenFlow Pro 网页版 `kuku.baidu.com`）的协议移植实现，模型 ID 形如
`kuku/<slug>`（如 `kuku/auto`、`kuku/glm-5.3`、`kuku/ernie-5.1`），同样走 `/v1` 与网关 Key。
上游是**网页端会话协议**：Cookie 换三件套 → 建会话 → 分配算力 → 取 SSE。

**账号**：只支持「浏览器登录」—— 在服务同机拉起独立 profile 的 Chromium 打开
`kuku.baidu.com`，扫码登录后由 CDP 读 HttpOnly Cookie 直接入池，支持多账号、启停、删除、
刷新验活（`refresh`）与探活（`test`）。

> ⚠️ **Cookie 必须过白名单**：上游只认 `BDUSS` / `BAUID` / `STOKEN` / `PTOKEN` 及其
> `_BFESS` 变体共 8 项（见 `server/upstream/cookie.ts`）。把浏览器里所有 Cookie 原样拼进去
> 会被判「未登录」（`errno=-6`）—— 这是本渠道最容易踩的坑。

**请求链路**（`server/upstream/client.ts`）：`common/userreport` 换取
`{bdstoken, uinfo, uk}`（600 秒缓存 + 单飞 Promise，避免并发刷成不同值）→
`sendmsg` 建会话 → `idallochstr` 分配算力 → `sessionswitch`（容错忽略）→
`sse/getchatcontent` 拿 SSE。**每轮都新建上游会话**，因此上游没有服务端多轮上下文，
多轮历史在 `server/gateway/prompt.ts` 里压平成单条 prompt（`[系统指令] ` /
`[助手之前的回复] ` 前缀）。

**工具调用（best-effort）**：上游没有原生 `tools`。带 `tools` 的请求会把工具定义渲染成文本
协议注入 prompt，再从回复尾部按定界符解析回标准 `tool_calls`（`arguments` 必须能 parse 成
对象，否则整条丢弃）。**流式带 `tools` 时会先缓冲全文**、命中才一次性下发聚合的
`tool_calls` delta（末块 `finish_reason="tool_calls"`），因此首字节延迟接近整段生成时间；
不带 `tools` 时逐 delta 透传，保持低延迟。自定义工具可能被上游人格拒绝，属预期行为。

**签到**：`freepoint/homenew` 取任务面板，`freepoint/taskComplete`（**form 编码**）领
`LOGIN`（每日登录）与 `CHAT`（完成一次对话）；`INVITE_*` 需要邀请好友，不做自动完成。
设置里可开「每日自动签到」并指定 0–23 时的签到时刻，同一天不会重复签。

**模型目录**：上游不给上下文窗口，`listModels()` 用保守常量（`context_window` 131072、
`max_tokens` 8192、`input` 仅 `text`）—— **是估计值，不是实测**。13 个模型可逐个隐藏。

**管理接口**（`/admin/api/kuku`，需管理密钥）：

| 分组   | 端点                                                                                                                    |
| ------ | ----------------------------------------------------------------------------------------------------------------------- |
| 账号   | `GET /accounts`、`PATCH /accounts/:id`、`DELETE /accounts/:id`、`POST /accounts/:id/{refresh,test,checkin}`、`GET /accounts/:id/board` |
| 浏览器 | `POST /accounts/browser/start`、`GET /accounts/browser/poll`、`POST /accounts/browser/cancel`                            |
| 签到   | `POST /checkin`（全部账号）                                                                                             |
| 模型   | `GET /models`、`POST /models/visibility`                                                                                |
| 设置   | `GET /settings`、`PUT /settings`、`GET /endpoint`、`GET /system`                                                        |
| 备份   | `GET /export`、`POST /import`                                                                                           |

> ⚠️ **TLS 指纹**：参考实现用 `curl_cffi` 伪造 Chrome 指纹，本模块走 Node 原生 `fetch`，
> 指纹不同。若上游开始风控，`errno` / `status.code` 与原始响应片段会透出到账号卡的
> `lastError`；所有出站请求都收敛在 `server/upstream/client.ts`，届时只需替换这一个入口。

**参考项目**：协议语义来自 `kuku2api-main`（独立实现参考，本项目用 TypeScript 重写，
不复制其代码）。

#### dumate 概览

百度搭子（网页端 `www.dumate.cn`）的协议移植实现，模型 ID 形如 `dumate/<slug>`（如
`dumate/model-text`、`dumate/deepseek-v41-flash`），同样走 `/v1` 与网关 Key。

**与其它三个渠道最大的不同**：上游模型网关本身就是标准 OpenAI 协议
（`dumate-svc.baidu.com/gateway/apis/v1/chat/completions`），所以聊天**直通** —— 不压平
prompt、不翻译 SSE、不需要工具调用的文本协议转换（`gateway/translate.ts` 里只剩本地错误
形状）。私有部分只有鉴权：网页 Cookie 换一把约 1 小时的 bearer token，到期前 5 分钟自动换新。

**账号**：只支持「浏览器登录」 —— 在服务同机拉起独立 profile 的 Chromium 走百度 SSO
（`login.bce.baidu.com`），登录后必须真正落到 `console.bce.baidu.com` 的两个地址，让服务端
种下 `bce-long-term-sessionid`（缺它调 `/api/dumate/*` 一律 401），再由 CDP 读 HttpOnly Cookie
直接入池。也支持从上游「备份与恢复」导入（见下）。

> ⚠️ **浏览器抓到的 Cookie 要全量保留，不能按鉴权白名单裁**：上游除 passport 的 `BDUSS` 外
> 还依赖 console 域会话 Cookie（`bce-long-term-sessionid`），裁到 10 项白名单会稳定 401。
> `fromBrowserCookies` 因此只做「丢空值 + 同名取 domain 更具体者」；`normalizeCookie` 的白名单
> 留给「粘贴进来的整段 Cookie 头」这类不可信入口。CDP 拿到的 Cookie 是刚登录的新鲜凭证，
> **直接入池不等验活**（验活失败不该让「登录成功但账号池是空的」），随后后台 `refresh()`
> 补昵称与积分。

**签到与积分**：`points/loginBonus` 领每日签到（**空 POST**，网页端不带请求体，带 `{}` 会被
上游按另一条分支处理）；`activity/growth-plan/tasks` 查任务面板，`task/complete` 逐个提交
（任务要先查出 `task_id`）。余额来自 `points/quota_overview`（必须带
`clientType` 与 `timezone` 两个查询参数），口径是 **`totalPoints - usedPoints`**；解析不到就
保持旧值，**不写 0**。账号面板的「刷新」会同时签票与查积分。

> ⚠️ **网页接口必须带 `X-Dumate-Client-Type: web`、`Origin`、`Referer: <base>/app`**：缺了会
> 被上游网关回 `403 {"error":"forbidden"}` —— 文案看着像 Cookie 失效，实际与 Cookie 无关。
> 本模块只把 **401** 判为凭证失效；403 视为网关层拒绝，换域重试（见下）。

> ⚠️ **两个生产域的差异（已内置容灾）**：`www.dumate.cn` 对 `activity/growth-plan/*` 固定回
> 网关层裸 403、对 `points/quota_overview` 回 `200 + content-length:0`；同一份 Cookie 换
> `dumate.baidu.com` 就正常。所以 `webCall` 在「裸 403 / GET 空 200」时换域重试；**POST 有副
> 作用，空体不换域**（避免签到被重放两次）。回落只在 base 本身属于生产域时启用，自建/测试
> 环境不会把 Cookie 重放到生产域。

**模型目录**：上游把列表写死在前端，没有可拉取的接口 —— 这里是**常量快照**
（`shared/constants.ts` 的 `DUMATE_MODELS`，2026-12-07 抄录），因此没有「刷新目录」接口，
只支持逐个隐藏。`/v1/models` 按 OpenAI 标准字段输出 `context_window` / `max_tokens` / `input`。

**自动任务**：设置里可开「每日自动签到」并指定 0–23 时的签到时刻（同一天不重复签）；
保活（`refresh` 换 token）按分钟间隔，`0` 表示关闭。调度每 5 分钟看一次「该不该做」，
容器休眠后恢复也不会漏。

**管理接口**（`/admin/api/dumate`，需管理密钥）：

| 分组   | 端点                                                                                                                          |
| ------ | ----------------------------------------------------------------------------------------------------------------------------- |
| 账号   | `GET /accounts`、`PATCH /accounts/:id`、`DELETE /accounts/:id`、`POST /accounts/:id/{refresh,test,checkin}`、`GET /accounts/:id/board` |
| 浏览器 | `POST /accounts/browser/start`、`GET /accounts/browser/poll`、`POST /accounts/browser/cancel`                                  |
| 签到   | `POST /checkin`（全部账号）                                                                                                    |
| 模型   | `GET /models`、`POST /models/visibility`                                                                                       |
| 设置   | `GET /settings`、`PUT /settings`、`GET /endpoint`、`GET /system`                                                               |
| 备份   | `GET /export`、`POST /import`                                                                                                  |

**备份与恢复**：与其它渠道一致，跟着上游「设置 → 备份与恢复」走，备份文件里多一段 `dumate`
子结构（`format: "dumate/accounts"`）；`replace` 整体替换、`merge` 按 `uk`（`BDUSS` 的稳定
摘要）跳过已存在项。导入**不验活**，账号先标 `sessionOk=false`，由探活/保活转正。

> ⚠️ 凭据同样是明文进备份（密文的 AAD 绑本机 `secret.key`，跨机解不开），备份文件请按
> 敏感信息保管。

**参考项目**：协议语义来自 `dumate2api-main`（独立实现参考，本项目用 TypeScript 重写，
不复制其代码）。

#### 开发者：新增平行渠道（四套模板）

先选模板，再照抄。四个渠道的**外层契约完全一致**（见下面「三个接入点」），差别只在
`server/` 里有多少业务。按目标上游挑一个当母本：

| 契约项   | `astudio2`（重型）                                                               | `lingxi`（轻量）                                       | `kuku`（轻量）                                          | `dumate`（直通）                                        |
| -------- | -------------------------------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------- | ------------------------------------------------------- |
| 工厂     | `createAstudio2({ home, logger })`                                               | `createLingxi({ dataDir, config?, version? })`         | `createKuku({ dataDir, config?, version? })`            | `createDumate({ dataDir, config?, version? })`          |
| 聊天     | `handleChat({ res, body, caller, signal }) => Promise<boolean>`（返回是否已接管） | `handleChat(res, body, model, signal) => Promise<void>` | `handleChat(res, body, model, signal) => Promise<void>` | `handleChat(res, body, model, signal) => Promise<void>` |
| 模型     | `listModels() => any[]`                                                          | `listModels() => any[]`                                | `listModels() => any[]`                                 | `listModels() => any[]`                                 |
| 管理 API | `router` 挂 `/admin/api/astudio2`                                                | `router` 挂 `/admin/api/lingxi`                        | `router` 挂 `/admin/api/kuku`                           | `router` 挂 `/admin/api/dumate`                         |
| 备份     | `exportAstudioBackup(store, masterKey)` / `importAstudioBackup(...)`             | `exportBundle()` / `importBundle(raw, mode)`           | `exportBundle()` / `importBundle(raw, mode)`            | `exportBundle()` / `importBundle(raw, mode)`            |
| 数据目录 | `<home>/astudio2`                                                                | `<home>/lingxi`                                        | `<home>/kuku`                                           | `<home>/dumate`                                         |

**模板 A（`astudio2`）：上游要登录、有积分/权益、请求要修复与降级**

```text
src/modules/astudio2/
├── index.ts            # createAstudio2()：契约出口 + 全部管理路由
├── shared/             # constants.ts（上游基址/前缀）、types.ts（跨端类型）
└── server/
    ├── astron/         # 上游协议：client / session / accounts / catalog
    ├── gateway/        # select 选号 → relay 转发 → repair 修请求 → sse 翻译 → usage
    ├── store/          # state 落盘（atomic / schema / logs）
    ├── crypto/         # secretbox / apikey / password / session
    ├── auth.ts         # 手机号 + 验证码登录
    ├── services.ts     # 业务对象装配（accounts / catalog / store / masterKey）
    ├── scheduler.ts    # 定时签到 / 保活 / 目录刷新
    └── backup.ts       # 备份子结构导出、导入（merge / replace）
```

**模板 B（`lingxi`）：一条凭据就能用，主要工作是翻译 SSE**

```text
src/modules/lingxi/
├── index.ts            # createLingxi()：契约出口 + 全部管理路由
├── shared/             # constants.ts（上游基址/前缀）、types.ts（跨端类型）
└── server/
    ├── upstream/       # client（sessions → runs → chat 三步）/ cookie 解析 / ws
    ├── gateway/        # chat 编排 + translate（SSE → OpenAI chunk，含分片工具调用）
    ├── store/          # state 落盘（atomic / schema）
    ├── crypto/         # secretbox（AAD 绑本机 secret.key）
    ├── accounts.ts     # 导入验活、选号、签到、探活
    ├── catalog.ts      # 模型目录（sessions/plans）
    ├── tasks.ts        # 任务中心（签到 / 体验任务）
    ├── browser-login.ts # CDP 抓 HttpOnly 凭据
    ├── backup.ts       # 备份子结构
    └── config / logger / scheduler / util
```

**模板 C（`kuku`）：网页端 Cookie 换令牌，主要工作在 SSE + prompt 层协议**

```text
src/modules/kuku/
├── index.ts            # createKuku()：契约出口 + 全部管理路由
├── shared/             # constants.ts（上游基址/前缀/模型快照）、types.ts（跨端类型）
└── server/
    ├── upstream/       # client（userreport 换三件套 → sendmsg → idallochstr → sse）/
    │                   #   sse（data: 帧解析）/ cookie（8 项鉴权白名单）
    ├── gateway/        # chat 编排 / prompt 压平多轮 / toolcall（文本协议注入+解析）/
    │                   #   translate（OpenAI chunk 组装）
    ├── store/          # state 落盘（atomic / schema）
    ├── crypto/         # secretbox（AAD 绑本机 secret.key）
    ├── accounts.ts     # 入池验活、选号、探活
    ├── catalog.ts      # 静态模型目录 + 可见性
    ├── checkin.ts      # freepoint 任务面板与领取（form 编码）
    ├── browser-login.ts # CDP 抓 HttpOnly Cookie
    ├── backup.ts       # 备份子结构
    └── config / logger / scheduler / util
```

**模板 D（`dumate`）：上游就是 OpenAI 协议，主要工作在鉴权与容灾**

```text
src/modules/dumate/
├── index.ts            # createDumate()：契约出口 + 全部管理路由
├── shared/             # constants.ts（上游基址/网页端点/模型快照）、types.ts（跨端类型）
└── server/
    ├── upstream/       # client（Cookie → token，带域容灾 + 请求头）/ cookie（全量去重 + 白名单）/
    │                   #   points（totalPoints - usedPoints）
    ├── gateway/        # chat 编排（直通上游 OpenAI 网关）/ translate（只剩本地错误形状）
    ├── store/          # state 落盘（atomic / schema）
    ├── crypto/         # secretbox（AAD 绑本机 secret.key）
    ├── accounts.ts     # 入池、刷新（顺带查积分）、探活
    ├── catalog.ts      # 静态模型目录 + 可见性
    ├── checkin.ts      # 每日签到 / 成长计划任务 / 面板
    ├── browser-login.ts # SSO → console 落会话 → CDP 抓 HttpOnly Cookie
    ├── backup.ts       # 备份子结构
    └── config / logger / scheduler / util
```

**三个接入点（四套模板共用）**

1. `src/server.ts` 装配：

```ts
const astudio2 = await createAstudio2({ home: host.home, logger })
const lingxi = await createLingxi({ dataDir: join(host.home, "lingxi") })
const kuku = await createKuku({ dataDir: join(host.home, "kuku") })
const dumate = await createDumate({ dataDir: join(host.home, "dumate") })
const { proxyToGateway } = createGatewayController({
  host,
  callerGate,
  logger,
  upstreamTimeoutMs,
  astudio2,
  lingxi,
  kuku,
  dumate,
})
adminApi.use("/api/astudio2", adminGuard, astudio2.router)
adminApi.use("/api/lingxi", adminGuard, lingxi.router)
adminApi.use("/api/kuku", adminGuard, kuku.router)
adminApi.use("/api/dumate", adminGuard, dumate.router)
```

2. `src/modules/gateway/gateway.controller.ts` 分流（在 `proxyToGateway` 里）：

- 只在 `url.pathname === "/v1/chat/completions"` 且 `parsed.model.startsWith("<prefix>/")` 时接管；
- **必须先自己核 Bearer**（`locallyAuthorized`）：这条分支不经过上游网关，漏了等于自带一条
  无鉴权入口；
- 请求体已读进 `bufferedBody`，分支没命中时必须复用它继续转发（流已被消费）；
- `/v1/models` 分支把 `xxx.listModels()` 并进 `payload.data` —— 上游 8326 没起来也要能返回
  本渠道的模型。

3. 上游「备份与恢复」旁路（同在 `server.ts` 的 RPC 转发处）：

- 导出：先让上游返回，再往 `payload` 里贴 `payload.<channel> = xxx.exportBundle()`；
- 导入：取出子结构各自导入 → 从 `payload` 里 `delete` 掉再转发上游 → 把导入结果并回响应；
- 子结构解析失败只记 `xxxError`，**不能**拖垮上游账号池的导入。

**前端接入（四套共用）**

1. `web/api/<channel>.ts` —— API 封装（对齐 `web/api/astudio2.ts` / `web/api/lingxi.ts` / `web/api/kuku.ts` / `web/api/dumate.ts`）；
2. `web/pages/<channel>/index.tsx`（+ `*.module.less`）—— 页面本体；
3. `web/routes.tsx` —— `lazy(() => import("./pages/<channel>/index"))` + 一条路由；
4. `web/pages/channels/<Channel>RailGroup.tsx`（+ `.module.less`）—— 渠道页左侧 rail 分组。

给新渠道自检一遍：`/v1/models` 能返回模型、带前缀的请求能分流、Bearer 错时返回 401、
`/v1/chat/completions` 的流式与非流式都通（带 `tools` 各试一次）、备份导出再导入能还原，
以及 `stop()` 里确实停了调度器并 `flush` 了状态。

> ⚠️ **模型字段必须对齐 OpenAI 标准**：`/v1/models` 是 codebuddy / Codex / Cline 等 agent
> 判断上下文窗口、触发「自动压缩对话」的依据。这些客户端读的是标准字段
> `context_window`（窗口上限）与 `max_tokens`（输出预算），**不是** AStudio 风格的非标准名
> `max_output_tokens` / `input_modalities`。新增渠道的 `listModels()` 至少要返回
> `context_window`、`max_tokens`、`input`，否则 agent 读不到窗口信息、不会在历史超长时
> 自动压缩，会话会被上游拒收。非标准字段可作为扩展字段保留，但不能替代标准字段。

### 聚合路由

| 路由                     | 行为                                                                     |
| ------------------------ | ------------------------------------------------------------------------ |
| `aggregate/<规范模型名>` | 把同一模型在各渠道的条目归一化，按额度临期顺序选号，失败时切换下一个候选 |
| `jet-hub-auto/auto`      | 在候选渠道中自动挑选可用者与模型                                         |

需先配置好对应渠道的账号，否则目录为空；可在 `/admin` 的「聚合 (跨渠道)」面板设置轮换。

---

🛠 完整的镜像标签、环境变量、状态目录、账号迁移、反向代理、安全边界、常见问题，以及
架构 / 测试 / 上游升级流程等开发内容，见 [`AGENTS.md`](AGENTS.md)。历次变更见
[GitHub Releases](https://github.com/zhuweiyou/codearts2api/releases)。
