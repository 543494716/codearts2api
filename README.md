# codearts2api

把 [`dsh-providers-hub`](https://github.com/iJetLi/dsh-providers-hub) 的
**Jet Hub 多渠道账号管理**与**本机 OpenAI 网关**搬到独立后端运行，**不依赖 DSH 宿主**，
面向自建服务与容器部署。

它不 fork 上游代码，而是直接把上游的插件装载起来 —— 所以**渠道、模型、协议、界面
都跟着上游走**，本项目自己只负责鉴权、状态隔离与对外接口。在此之上另有**自带业务层**
的平行渠道（`astudio2/`、`lingxi/`、`kuku/`、`dumate/`，以及 `KroWorkcn/`、`KroWork/`、
`KBot/`、`QuWork2/`、`teleagent/`、`catpaw/`、`scnet/`、`phanthy/`、`inkstone/`、`codar/`、`atomcode/`、`meoo/`、`capy/`、`freecode/`），不依赖上游插件网关，见下文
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
本仓库自己的网关**，其余请求仍反代 8326（该网关由 `patches/dsh-providers-hub@0.3.0-rc.2.patch`
修补两处：流式首帧前上游失败时先于 200 SSE 头返回真实 4xx JSON，并把 marvis 适配器里
**已被上游重新拉黑的 system 身份句替换值**（旧值 `You are an AI agent for coding work` 现也返回
403/4100406，换成 `You are an AI coding agent`）更新到当前放行措辞——否则 CodeBuddy 的 system
首句经改写后仍被拒，客户端只显示「模型本次未返回任何内容」而不是真实上游原因）。当前有 `astudio2`、`lingxi`、`kuku`、`dumate`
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
| `catpaw/` | CatPaw 妙手 | 网页登录（passport 登录页 + 轮询 `poll-token` 换令牌），或手动导入 `accessToken` / 完整 `auth.json` | 支持多账号轮换/指定账号、积分（`credit/balance`）查询、手动/自动签到（上游无签到活动，如实记录为「无需签到」）与模型目录刷新（`maas/model-types`）；对话直连妙手网关 `round/event/turn` 状态机 + SSE |
| `scnet/` | SCNet 超算互联网 | 账号密码（RSA-512 加密）/ 手机验证码 / API Key 三选一，或手动导入 JSON、纯文本（`sk-…` / 账号密码两行 / `token: eyJ…`）；桌面端加密会话文件拒绝导入 | 登录后自动补齐团队账号、模型授权与 Activity API Key；额度按模型聚合套餐，每日自动签到（北京时间）领活动券 + 设备券；对话直连 `api.scnet.cn` 并统一转成 OpenAI SSE / 非流式 |
| `phanthy/` | PhanthyWork | OAuth 2.1 + PKCE 粘贴授权码（完成页地址或 `code#state`），或手动导入 `refresh_token` / `credentials.json` | 三把 Ed25519 设备密钥 + 桌面设备注册 + `desktop-inference-v2` 推理证明；积分钱包与套餐查询、每日登录积分签到；对话按 Anthropic `/v1/messages` 协议并输出 OpenAI SSE / 非流式，转发前清洗注入提示词中的模型身份声明 |
| `inkstone/` | 书生·端砚（InternInkStone） | API Key（`sk-…`，长期有效）、官方登录页（服务端拉起独立浏览器窗口，登录后自动捕获 `?code=` 换 `uaa-token`，失败可粘贴回跳地址手动完成）、或手动导入 `uaa-token` Cookie / 账号 JSON | 双通道统一：有 `uaa-token` 走客户端协议通道（`/api/orbit/v1/local-agent/*`，单价更低），否则 `auto` 自动降级到 OpenAI 兼容 API Key 通道；模型统一暴露为 `inkstone/<model>`，额外暴露 SystemOne 决策模型 `inkstone/intern-decision-4b`；额度按 5 小时 / 7 天窗口 + 月度免费包，每月免费墨点签到（官方幂等接口，按北京时间月份，每账号每月一次） |
| `codar/` | Codar 科搭 | 网页登录（服务端拉起独立浏览器打开 `codar-web.speedai.com`，微信扫码 / 手机号登录后在页面内捕获登录响应与 `/api/web/auth/speedai` 请求头里的 JWT——新版网页端 token 不落 localStorage，同时保留旧版 localStorage 读取兜底），或粘贴 JWT 令牌（`eyJ…`，调 `/api/user/self` 校验身份），或从本机 Codar 客户端导入（`~/.codar/config.json` 的 `provider_profiles[].speedai.token`）；手动导入纯文本/JSON 可一次含多条 JWT | 上游原生 OpenAI 兼容，`/v1/chat/completions` 去掉前缀后直连 `api.claw.speedai.com` 透传（流式/非流式、`tools`/`tool_calls` 原样）；模型目录来自公开接口 `/v1/codar/models`（带 `context_window`），统一暴露为 `codar/<model>`；额度 `/v1/gettoken`（失败回退 `/v1/agent/balance`）；每日签到 `/v1/daily-sign/status` → `/v1/daily-sign`（上游今日已签记 `done` 并展示「今日已签到」）；JWT 到期前自动 `/v1/token/refresh` 续期，可选保活定时换新 |
| `atomcode/` | AtomCode | 浏览器 OAuth（服务端拉起独立临时 profile 浏览器窗口打开 AtomGit 授权页，登录代理 `/auth/login` → 轮询 `/auth/check` → `/auth/token`，可连续登录多个不同账号），或手动导入含 `accessToken` / `refreshToken` / `uid` 的 JSON | 三服务面：OAuth broker `acs.atomgit.com`、CodingPlan `api.gitcode.com/api/v5`（套餐状态/模型目录/领取套餐）、对话网关 `llm-api.atomgit.com/v1`；对话请求带 `atomcode-signing-v1` 签名头与 `x-atomcode-session-id`（按账号持久化 UUID），版本号 UA 自动跟踪 `Cargo.toml`（12h TTL）；模型按套餐档位实时拉取并清洗成安全 key（真实 id 存 `rawId`），统一暴露为 `atomcode/<key>`，失败/未登录回退内置兜底模型；额度展示主用量窗口「已用/总量」并保留完整多窗口；「签到」即按 Max→Pro→Lite 幂等领取套餐（无需领取时记 `skipped`）；令牌过期前自动刷新，400/401/403 进入 15min 冷却；每日模型名校验已接入 |
| `meoo/` | Meoo | 设备码授权登录（`meoo.com/cli/login?session_id=…`，服务端轮询授权状态并自动建号），或手动导入 Cookie / 个人 AK（`meoo_ak_…`）/ 凭据 JSON（支持纯文本多行批量） | 上游 `meoo.com`：Cookie 用于身份 `/api/v1/user/me`、创建个人 AK `/api/v1/user/api-keys`、签到 `/api/mc/entitlement/init`；个人 AK 用于身份 `/open/v1/cli-compat/account/identity`、积分 `/account/points` 与项目/云服务开通（`QUOTA_EXCEEDED` 时只读查找本人已开通项目复用）；项目 AK 用于对话（`https://api.meoo.host/meoo-ai/compatible-mode/v1/chat/completions`）与模型目录；凭据整体加密落盘（AAD `meoo:<id>`），按 userId 去重；模型目录为内置模型与上游 `/models` 并集、默认别名同时暴露，统一 `meoo/<model>`，5 分钟缓存失败保留旧目录；对话整形 `max_completion_tokens`→`max_tokens`、`n=1`、流式 usage 帧按需过滤；每次最多尝试 4 个账号，401/403/429/502/503 与余额不足换号冷却，错误脱敏 `meoo_ak_` / `meoo_project_` |
| `capy/` | Capy | 网页登录（服务端拉起独立临时 profile 浏览器打开 `https://capy.ai/sign-in`，CDP 自动抓取 Clerk `__client` / `__session` Cookie，可连续登录多个账号或用「更新 Cookie」覆盖已有账号），也支持邮箱 + 密码（Clerk 两步 form 登录）、邮箱验证码（`/login/sms/send` + `/login/sms/verify`）与手动导入 Clerk 凭据（`clientJwt` + `sessionId`，或 `capy2api -dump` 的 `uid` / `session_id` / `client_jwt` / `org_ids`） | 逆向 Capy 桌面端 0.10.0：Clerk `https://clerk.capy.ai` 换 session JWT（Cookie `__client` + `Origin: capy://app`，网页来源 token 自动回退 `Origin: https://capy.ai`）、`/app` 业务 API、公开 `/api/v1`（org API Key `capy_…`）、设备隧道 `wss://device-tunnel-production.cloud.capy.ai/tunnel`（`capyd_…`）；登录后自动签发 API Key 并走绑定码流程创建并上线设备隧道，只转发免费模型（`/app/models` 零价 + routing `-ads` 双源），`tools` 通过提示词级 JSON envelope 桥接，统一 `capy/<model>`；支持渠道级代理（HTTP/HTTPS/SOCKS5/5H，同 KroWork 国际版）：启用后 Clerk 登录、业务 API、公开 SSE、设备隧道与浏览器登录窗口全走代理 |
| `freecode/` | Freecode | 网页登录（服务端拉起独立临时 profile 浏览器打开 `https://freecode.sh`，CDP 自动抓取 `__Secure-freecode.session_token` Cookie，可新建或更新已有账号），或粘贴导入裸会话令牌 / 原始 Cookie 头 / cURL（bash/cmd）/ Cookie-Editor JSON / 凭据 JSON（自动补齐 Cookie 名并校验会话有效性） | 参考 [`c1660181647-hash/freecode2api`](https://github.com/c1660181647-hash/freecode2api)：上游 `https://freecode.sh` / `https://auth.freecode.sh`；凭据加密落盘（AAD `freecode:<id>`）、按 userId 去重、最多 20 账号；账号展示今日用量比例与重置时间、累计消息/Token、云项目每日时长、存储占用与会话有效期；模型目录来自 `/api/workspace/funded-models?launches=1`（600s 缓存 + 兜底 `free`/`gemini-neon`/`muse-ember`/`freecode-desktop`），支持刷新、逐个隐藏与别名映射，统一暴露为 `freecode/<model>`；对话通过 REST 提交 prompt + WebSocket 只收事件（NDJSON 事件 reducer，失败按错误分类冷却并跨账号重试），`tools` 以 `<<<RELAY>>>` 文本中继桥接，长上下文默认按字符上限分片（可配 `truncate` / `reject`），流式/非流式输出思考内容、工具调用与真实用量；支持渠道级 HTTP/HTTPS/SOCKS5(5H) 代理（REST、WS 与浏览器登录窗口统一走代理）；上游无签到活动，如实标记为不支持；管理页 `/freecode`，管理接口 `/admin/api/freecode` |

- 每个渠道都支持在管理面板里手动粘贴 JSON 凭据导入、重复登录添加多个账号、指定当前账号、账号启停/改名/删除/刷新/测试、模型可见性开关与备份导出/导入。
- **对话历史不做服务端自动压缩**：所有平行渠道（含旧四个渠道 `astudio2`/`lingxi`/`kuku`/`dumate`、TeleAgent 独立入口 `/v1/chat/completions` 及全部 `extraChannels`）在转发时原样透传 `messages`，不再按 `context_window` 裁剪旧轮次或折叠交接摘要。上下文窗口由 agent 客户端依据 `/v1/models` 的 `context_window` 自行管理。
- **默认思考程度**：所有平行渠道在 `/v1/chat/completions` 转发前，若请求未指定思考程度（`reasoning_effort` 与 `reasoning.effort` 都缺省）则统一补 `reasoning_effort: "high"`；agent 只要显式指定了任意档位（含 `none`/`off` 关闭值）就原样保留、按其设置执行。支持该字段的渠道（如 `lingxi/`、`teleagent/`、`phanthy/`、`scnet/`、`astudio2/`、`atomcode/` 等）据此透传或映射到上游思考档位，不支持的渠道按自身协议忽略。TeleAgent 独立入口同样适用。
- **每日模型名校验**：所有平行渠道在转发对话前，每天首次请求会刷新一次上游模型目录并比对请求的模型名（剥离渠道前缀后、不区分大小写）；对不上目录时直接回 `400`（`invalid_request_error` / `model_not_found`），报错里带近似模型名建议与当前可用列表，避免上游以含义不明的错误拒收或渠道悄悄回退到默认模型。目录为空（还没拉到过或账号/网络异常）时跳过判断，刷新失败按 1 分钟退避重试，不阻断对话；内置静态目录的渠道（如 `teleagent/`）不刷新但仍比对。
- Jet Hub 设置里的「备份 / 导出」会同步写入全部平行渠道子结构（`astudio2`/`lingxi`/`kuku`/`dumate`/`kroworkcn`/`krowork`/`kbot`/`quwork2`/`teleagent`/`catpaw`/`scnet`/`phanthy`/`inkstone`/`codar`/`atomcode`/`meoo`/`capy`/`freecode`），「恢复」时一并按合并/替换导入。
- 带有效期的临时凭据到期后需重新登录；备份文件里的凭据为明文，请按敏感信息保管。
- 渠道管理页左侧「平行渠道」分组里会多出下面这些行；路由页面为 `/kroworkcn`、`/krowork`、`/kbot`、`/quwork2`、`/teleagent`、`/catpaw`、`/scnet`、`/phanthy`、`/inkstone`、`/codar`、`/atomcode`、`/meoo`、`/capy`、`/freecode`。
- 其中 `TeleAgent/`（路由 `/teleagent`，管理接口 `/admin/api/teleagent`）是**自包含渠道**：账号密码登录、签到、保活、对话全部内置实现，不依赖 Agent2API 或本机 TeleAgent 客户端；管理页提供完整的账号/登录/签到/保活操作。

#### TeleAgent 概览（自包含）

- **自包含原则**：`teleagent` 是一个自成体系的平行渠道：账号密码登录（RSA + 自动识别滑块验证码 → `operationToken` JWT）、每日自动/手动签到、云电脑实例保活与自愈、对话直连云端 sapi（`https://agent.teleai.com.cn/superCowork/sapi/api/v1/chat/completions`，两步 HMAC `superagent-auth-v1`）。不依赖 Agent2API、不要求本机安装 TeleAgent 客户端、不依赖主服务的 Jet Hub 上游网关。
- **两种启动方式**：
  - 嵌入主服务：随 `pnpm start` 一起加载，管理页 `/teleagent`，网关内按前缀直接分流。
  - 独立进程：`pnpm run start:teleagent`（开发 `pnpm run dev:teleagent`），只暴露 TeleAgent 自己的 `/v1/models`、`/v1/chat/completions`、`/health` 与 `/admin/api/teleagent`。
- **配置结构**：
  - 数据目录：`TELEAGENT_DATA_DIR`（或 `--data-dir`），默认 `<CODEARTS2API_HOME 或 ~/.codearts2api>/teleagent`。
  - 状态文件 `<dataDir>/state.json`：`{ version, settings: { rotate, autoCheckin, checkinHour, keepaliveEnabled, keepaliveRefreshSec, autoRelogin, gatewayRelayKey, reasoningDefault }, accounts: [...], hidden: [], extra: {} }`；账号凭据（token / 密码）以 AES-256-GCM 加密存于 `accounts[].credsEnc`，主密钥在 `<dataDir>/secret.key`（可用 `TELEAGENT_SECRET_KEY` 指定）。
  - 访问密钥：`<dataDir>/client-key` 自动生成（也可用 `TELEAGENT_API_KEY`/`--client-api-key` 指定），客户端以 `Authorization: Bearer <key>` 调用 `/v1/*`；`TELEAGENT_ADMIN_KEY`（或 `--admin-api-key`）设置后，`/admin/api/teleagent/*` 需 Bearer 校验；未设置时管理接口仅允许回环地址访问。
  - 监听参数：`TELEAGENT_HOST`（默认 `127.0.0.1`）、`TELEAGENT_PORT`（默认 `8090`），也可用 `--host` / `--port`。
- **登录**：管理页「账号密码登录」填手机号 + 密码即可（滑块自动识别）；也支持「手动导入」粘贴网页端 Cookie 中的 `operationToken`（JWT）。勾选「记住密码」后会话失效（401）会自动用保存的密码重登。最多 20 个账号，可轮换/指定账号。
- **签到**：`checkDayTask` 查今日状态 → 未领则 `checkTask?type=daily_login` → 刷新余额；自动签到按北京时间到点后每账号每天最多一次，手动签到支持单账号与全部账号；签到事件写入总览「平行渠道签到记录」。
- **保活**：每轮 `instance/list` → 关机/排队自动 `instance/start` 拉起 → `instance/refresh` / `instance/heartbeat` 活跃信号 → `instance/connect` 换票；间隔默认 1800 秒（可配置 120–7200）。
- **模型暴露规则**：内置 TeleAgent 官方模型目录（`chat-pro` / `chat-flagship` / `chat-flash` / `xing4.1-preview` / `qwen4-max` / `kimi-k3.1-pro-a` / `deepseek-v4.1-flash-1214`），统一暴露为 `teleagent/<model>`。前缀兼容 `teleagnet/`（备用拼写），两者都通过同一个 `matchesModel` 判定。任何不匹配这两个前缀的模型在独立入口直接返回 400，不会回落到上游网关。
- **对话**：请求体经白名单过滤后发往云端 sapi，携带两步 HMAC 签名头与内置网关 Key；对话前有内容预检（明确 `passed=true` 才放行）；上游 SSE 逐帧透传并脱敏（改写 `model` 为客户端请求值）。401/登录页时提示重新登录。
- **备份**：备份子结构 `teleagent` 保存设置与账号池（token / 密码为明文，请按敏感信息保管）；`replace` 整体替换、`merge` 合并。
- **管理接口**（`/admin/api/teleagent`，嵌入主服务时需管理密钥；独立进程按上述管理鉴权）：`GET /endpoint`、`GET /system`、`GET /settings`、`PUT /settings`、`GET /accounts`、`POST /accounts/import`、`POST /login/start`、`GET /login/poll`、`POST /checkin`、`POST /accounts/:id/checkin`、`GET /models`、`POST /models/refresh`、`POST /models/visibility`、`GET /export`、`POST /import`。

#### CatPaw 妙手概览（自包含）

- **协议来源**：参考 [MUHUIX/AgentHub](https://github.com/MUHUIX/AgentHub) 的 CatPaw 管理协议（`credentials`/`catalog`/`balance`/`management`）与开源实现 `magpie-catpaw-auth` 的对话协议，在 `src/modules/catpaw/` 内置实现，不依赖上游插件网关。
- **登录 / 凭据**：管理页「网页登录」会在新标签页打开妙手 passport 登录页（`/api/gateway/passport/login-config`），服务端每 2 秒轮询 `/api/gateway/passport/poll-token?sid=` 换取 `accessToken`，再调 `current-user` 取用户信息并加密落盘。也支持手动导入 `{"token":"X-Passport-Token","uid":"可选","name":"可选"}` 或完整 `auth.json`（`auth.accessToken` / `account.loginName`）。最多 20 个账号，可轮换/指定账号。
- **对话**：直连妙手网关 `https://ai.catpaw.meituan.com`，按状态机转发 `POST /api/agent/conversation/round`（新会话全量历史 / 会话续接新消息）、`event`（`running` / `completed` / `failed` / `canceled`）、`turn`（`text/event-stream` SSE）与 `turn/stop`；支持会话续接（fingerprint 链匹配）与工具结果续接（`tool_call_id` 匹配），OpenAI 侧支持 `tools` / `tool_choice`、图片输入（`image_url`）与 `reasoning_content`。请求头固定携带 `source: CatX`、`mode: CATX_APP`、`toolVersion: 2.0.2`、`permissionMode: unsafeBypassPermissions`。
- **积分与模型**：积分走 `https://catx.nocode.cn/api/gateway/credit/balance`（`X-Auth-Token`）；模型清单以内置静态表（`longcat-2.0`、`glm-5.3-flashx`、`glm-5.3-flash`、`glm-5.3`、`deepseek-v4-flash`、`deepseek-v4-pro`、`minimax-m3`、`kimi-k3` 等）为底，可刷新账号专属目录（`POST /api/agent/maas/model-types`），统一暴露为 `catpaw/<model>`。
- **签到与保活**：参考 AgentHub 的语义，CatPaw（美团）上游没有每日签到活动，手动签到与每日自动签到（`settings.autoCheckin` / `checkinHour`，默认 9 点北京时间）均如实返回 `state: "unavailable"`（“CatPaw（美团）无签到活动，无需操作”）并记入签到日志与账号 `checkin` 状态；自动签到每账号每天最多记录一次。保活方面上游没有 token 续期/心跳接口（AgentHub 与社区实现均只读 `accessToken`，过期即 401），当前仅在 401 时记录 15 分钟冷却错误并清会话注册表，需重新登录刷新凭据。
- **管理接口**（`/admin/api/catpaw`）：`GET /endpoint`、`GET /system`、`GET /settings`、`PUT /settings`、`GET /accounts`、`POST /accounts/import`、`POST /login/start`、`GET /login/poll`、`POST /login/cancel`、`POST /accounts/:id/checkin`、`POST /checkin`、`GET /models`、`POST /models/refresh`、`POST /models/visibility`、`GET /export`、`POST /import`，以及通用账号操作（改名/启停/删除/刷新/测试/指定当前账号）。
- **状态目录**：`<CODEARTS2API_HOME>/catpaw`；凭据以 AES-256-GCM 加密存于 `accounts[].credsEnc`，主密钥在 `<dataDir>/secret.key`（可用 `CATPAW_SECRET_KEY` 指定）。备份子结构 `catpaw`。

#### SCNet 超算互联网概览（自包含）

- **协议来源**：按 `.scnet-ref`（SCNet 桌面端 4.4.0 的协议笔记与 Rust 实现）在 `src/modules/scnet/` 内置实现，不依赖上游插件网关、不依赖 SCNet 客户端。
- **两套面**：管理面 `https://www.scnet.cn`（`token` 请求头 + 会话 Cookie，固定 `source: Electron`、`version: 4.4.0`）；模型面 `https://api.scnet.cn/api/llm/v1`（`Authorization: Bearer sk-…`）。
- **登录**（管理页 `/scnet` 的「登录 / 导入」弹窗内有三个子页签）：
  - 账号密码：模块内置 RSA **SPKI 公钥 + PKCS#1 v1.5** 加密密码后 base64 提交（明文上限 53 字节）；勾选「记住密码」后会话失效可自动重登。
  - 手机验证码：`POST /login/sms/send` 保存发码响应的 Cookie 快照与 `smsId`（10 分钟有效）→ `POST /login/sms/verify` 复用该 Cookie 快照并附随机 `sensors_anon_id` 完成校验。
  - API Key：填 `sk-` 开头、长度 ≤ 512 的 Key，调用模型列表探活；此类账号**没有管理面会话**，不做额度与签到（管理页会标注「仅 API Key」）。
- **会话续期**：管理请求 401 时先 `current-user-info?includeToken=true&refresh=true` 续期；失败用桌面令牌重建会话；再失败用已保存的密码重登。
- **凭据导入**：JSON、纯文本（`sk-…`、两行「账号↵密码」、`token: eyJ…`）、Agent2API 导出结构都能递归提取；遇到桌面端 `desktopActiveSession.encrypted` 或加密 `sessions.json` 会明确拒绝，并提示改用密码 / 验证码 / API Key。
- **额度**：`/acx/charge/account/llmapi/resource/list/statistics` 按模型聚合套餐（过滤停用/过期，保留余额为 0 的有效套餐），叠加同模型总上限与余额，到期时间取最晚；结果缓存在账号状态里，概览与账号列表共用。
- **签到**：先查 `clientActivity` 并领取每日活动券，再按「每账号每活动一次」领取设备券（券码 = 设备序列号 AES-128-ECB/Pkcs7/base64）；上游返回 `1001`（已领完）不标记已领，留待后续重试。手动签到支持单账号与全部账号，每日自动签到按北京时间到点后每账号最多一次；事件写入总览「平行渠道签到记录」，失败不影响对话。
- **模型暴露规则**：目录来自 `GET /api/llm/v1/models`（启动后台拉一次，可手动刷新，刷新失败自动换下一个可用账号重试），统一暴露为 `scnet/<model>`；前缀判定大小写不敏感（`SCNet/` 也能路由），转发时剥前缀还原上游模型 ID。
- **对话**：上游固定 `stream: true` 且补 `stream_options.include_usage`；客户端要流式就逐帧转 SSE 并保证有结束原因与 `[DONE]`，非流式则聚合增量拼成标准 completion（上游直接回 JSON 时也能转 SSE/completion）。SSE 不设整体超时，客户端断开即中止上游。错误映射：401/403 → `login_required`、402 或 `Insufficient Balance` → `quota_exhausted`、429 → `rate_limited`、其余 4xx 保留状态、5xx → 502；所有错误消息统一脱敏 API Key / 访问令牌 / 密码 / `eyJ` 开头 JWT。
- **设置项**：`rotate`（轮换）、`autoCheckin`（每日自动签到）、`checkinHour`（0–23，默认 9）。指定账号会自动停止轮换。
- **状态目录**：`<CODEARTS2API_HOME>/scnet`；凭据以 AES-256-GCM 加密存于 `accounts[].credsEnc`（AAD 为 `scnet:<账号 id>`），主密钥在 `<dataDir>/secret.key`（可用 `SCNET_SECRET_KEY` 指定）。备份子结构 `scnet`，导出的 `format` 为 `scnet/accounts`。
- **管理接口**（`/admin/api/scnet`）：`GET /endpoint`、`GET /system`、`GET /settings`、`PUT /settings`、`GET /accounts`、`POST /accounts/import`、`POST /login/start`、`GET /login/poll`、`POST /login/cancel`、`POST /login/sms/send`、`POST /login/sms/verify`、`POST /accounts/:id/checkin`、`POST /checkin`、`GET /models`、`POST /models/refresh`、`POST /models/visibility`、`GET /export`、`POST /import`，以及通用账号操作（改名/启停/删除/刷新/测试/指定当前账号）。

#### PhanthyWork 概览（自包含）

- **协议来源**：按 `.phanthy-ref`（[`1720609125/phanthywork-agent2api`](https://github.com/1720609125/phanthywork-agent2api) 的 Rust 实现）在 `src/modules/phanthywork/` 内置实现，对齐 PhanthyWork 桌面端 2.56.2 + `phanthy-codeo` 0.2.22 内核，不依赖上游插件网关、不依赖 PhanthyWork 客户端。
- **登录 / 凭据**（管理页 `/phanthy` 的「网页授权登录 / 导入」弹窗）：
  - 网页授权：点「打开授权页」访问 `code.phanthy.com/oauth/authorize`（OAuth 2.1 + PKCE S256，`code=true` 粘贴式，不依赖本机回调），登录后把完成页地址（`https://code.phanthy.com/oauth/code/success?code=…`）或页面上的 `code#state` 粘贴回来点「完成登录」，用本次流程的 `code_verifier` 换 `access_token` / `refresh_token`。
  - 手动导入：粘贴 `refresh_token`、整个 `credentials.json`（递归提取 `refresh_token` / `refreshToken`）或授权码 / 回跳地址；可选客户端画像 `macos-arm64`（默认）/ `macos-x64` / `windows-x64`。
  - 令牌续期：`access_token` 提前 60 秒过期时用 `refresh_token` 走 `/oauth/token` 续期并保留原设备指纹。
- **设备身份与证明**：每个账号本地生成三把互不相同的 Ed25519 密钥（identity / device / inference），`installationId` 由 identity 公钥派生；首次对话 / 签到 / 刷新前用 v1 签名注册桌面设备（`POST /api/oauth/desktop-installations/register`）并换发推理票（`POST /api/oauth/activities/summary`），设备注册的 `device_signature` 与 `v1` 头共用同一组 `timestamp` / `nonce`（与参考 `api::send_signed` 一致）；对话请求带 `x-phanthy-cli-device` 虚拟指纹与 `desktop-inference-v2` 证明头。若账号已在官方桌面端绑定其它设备（409），对话不可用，但模型目录、额度与签到仍可用。
- **额度与签到**：`/api/work/rewards` + `/api/oauth/usage/summary` 展示可用积分与套餐来源；签到先查 `/api/oauth/rewards?type=daily_login` 核对今日是否已领，未领才提交 `/api/oauth/activities/daily-login/claim`（幂等键 `daily:<installationId>:<日期>`），用前后账单差核对到账积分。手动签到支持单账号与全部账号，每日自动签到按北京时间到点后每账号最多一次，事件写入总览「平行渠道签到记录」；签到或刷新领到积分后会立即刷新额度缓存，避免界面仍显示旧余额。
- **模型暴露规则**：目录来自 `GET /api/phanthy_code/models`（启动后台拉一次，可手动刷新，刷新失败自动换下一个可用账号重试），统一暴露为 `phanthy/<model>`。
- **对话**：转发前清洗 host / 第三方 Agent 注入提示词中的模型身份声明（Claude Code / DeepSeek Harness / 当前模型等），按 Anthropic `/v1/messages` 协议整形请求（`stream: true`、`max_tokens` 取目录上限与 128000 的较小值、`thinking.adaptive` + `output_config.effort`、system/messages 转 block 数组并加 `cache_control` 标记）；对话前 `task_quality` 预检，结束后补发伴随上报；解析上游 Anthropic SSE 并输出 OpenAI 流式分片或非流式 completion，保留 `usage` 与 `reasoning_content` / `tool_calls`；401 自动刷新令牌重试一次。错误按内容拦截 / 额度限流 / 令牌过期 / 其它分类映射并脱敏。
- **设置项**：`rotate`（轮换）、`autoCheckin`（每日自动签到）、`checkinHour`（0–23，默认 9）、`keepaliveEnabled`（保活，默认关闭）、`keepaliveRefreshSec`（保活间隔 120–7200 秒，默认 1800）。指定账号会自动停止轮换。保活开启后按间隔提前续期 `access_token`、维持桌面设备注册与推理票并刷新额度，避免长期不对话导致票过期。
- **状态目录**：`<CODEARTS2API_HOME>/phanthywork`；凭据以 AES-256-GCM 加密存于 `accounts[].credsEnc`（AAD 为 `phanthy:<账号 id>`），主密钥在 `<dataDir>/secret.key`（可用 `PHANTHY_SECRET_KEY` 指定）。备份子结构 `phanthy`，导出的 `format` 为 `phanthy/accounts`。
- **管理接口**（`/admin/api/phanthy`）：`GET /endpoint`、`GET /system`、`GET /settings`、`PUT /settings`、`GET /accounts`、`POST /accounts/import`、`POST /login/start`、`GET /login/poll`、`POST /login/choice`、`POST /login/cancel`、`POST /accounts/:id/checkin`、`POST /checkin`、`GET /models`、`POST /models/refresh`、`POST /models/visibility`、`GET /export`、`POST /import`，以及通用账号操作（改名/启停/删除/刷新/测试/指定当前账号）。

#### 书生·端砚概览（自包含）

- **协议来源**：参考 [`1214368261/agent2api-wasm-intern-inkstone`](https://github.com/1214368261/agent2api-wasm-intern-inkstone)（AGPL-3.0-only）在 `src/modules/inkstone/` 内置实现，不依赖上游插件网关、不要求本机安装 Agent2API WASM 插件。
- **双通道**：客户端协议通道（`uaa-token` + `ssoUid`，直连 `/api/orbit/v1/local-agent/*`，相对单价约为 API Key 通道的 1/25）与 API Key 通道（OpenAI 兼容 `sk-` Key）；`auto`（默认）优先客户端通道，登录态缺失/过期时自动降级到 API Key 通道，也可在设置里强绑 `client` / `api_key`。
- **登录 / 凭据**（管理页 `/inkstone` 的登录弹窗）：API Key；官方登录页（服务端拉起独立临时 profile 浏览器窗口，登录后自动捕获 `?code=` 换 `uaa-token`，自动捕获失败时把带 `code` 的完整地址粘贴回来即可）；手动导入 `uaa-token`（`eyJ…`）/ 控制台 Cookie / 账号 JSON / 纯文本。可选阿里云人机验证，多账号轮换或指定当前账号，凭据以 AES-256-GCM 加密落盘。
- **模型暴露规则**：目录来自客户端通道 `GET /api/orbit/v1/local-agent/models` 或 API Key 通道 `GET /v1/models`（启动后台拉一次，可手动刷新），统一暴露为 `inkstone/<model>`；模型条目带 `context_window`、`input`、`supports_tools`、`supports_reasoning`。额外暴露 SystemOne 决策模型 `inkstone/intern-decision-4b`（走 `/v1/systemone`）。支持深度思考、工具调用、图片输入与会话复用。
- **额度与签到**：额度为 5 小时 / 7 天限速窗口 + 月度免费包，展示「墨点」；每月免费墨点走官方幂等接口，按北京时间月份记录，每账号每月最多提交一次，支持手动签到与每日自动签到（`settings.autoCheckin` / `checkinHour`，默认 9 点），事件写入总览「平行渠道签到记录」。仅 API Key 账号没有管理面会话，无法查询额度与领取墨点。
- **状态目录**：`<CODEARTS2API_HOME>/inkstone`；主密钥在 `<dataDir>/secret.key`（可用 `INKSTONE_SECRET_KEY` 指定），凭据加密存于 `accounts[].credsEnc`。备份子结构 `inkstone`，`replace` 整体替换、`merge` 合并。
- **管理接口**（`/admin/api/inkstone`）：`GET /endpoint`、`GET /system`、`GET/PUT /settings`、`GET /accounts`、`POST /accounts/import`、`POST /accounts/import-local`、`POST /login/start`、`GET /login/poll`、`POST /login/cancel`、`POST /checkin`、`GET /models`、`POST /models/refresh`、`POST /models/visibility`、`GET /export`、`POST /import`，以及通用账号操作（改名/启停/删除/刷新/测试/指定当前账号/单账号签到）。

#### Codar 科搭概览（自包含）

- **协议来源**：参考 `refs/codar2api`（Go 实现，克隆于 `refs/`，已加入 `.gitignore` 不入库）在 `src/modules/codar/` 内置实现，不依赖上游插件网关、不要求本机安装 Codar 客户端。
- **上游服务**：对话与模型面 `https://api.claw.speedai.com`（`/v1/chat/completions`、`/v1/codar/models`、`/api/user/self`），钱包与签到面 `https://api.kuaipaper.com`（`/v1/gettoken`、`/v1/agent/balance`、`/v1/daily-sign*`、`/v1/token/refresh`）；统一 `Authorization: Bearer <JWT>`。
- **登录 / 凭据**（管理页 `/codar` 的登录弹窗）：
  - 网页登录（弹浏览器）：点击「网页登录（打开浏览器）」后由服务端拉起独立临时 profile 的 Chrome/Edge（CDP 调试端口，不影响日常浏览器），打开 `https://codar-web.speedai.com/`；用户在窗口里用微信扫码或手机号完成登录后，服务端在页面内注入钩子捕获 JWT——新版 codar-web 网页端模式下 token 只留在页面内存与 cookie 会话（`/api/web/auth/speedai`），不写入 localStorage，因此改为截获登录接口响应（`/v1/login`、`/v1/bind-phone`、`/v1/user/verify_ip`、`/v1/wechat/login/status`、`/v1/app-login/token`，忽略 `code=201`、`ip_verify_required`、`bind_phone_required` 的临时 token）与 `/api/web/auth/speedai` 请求头里的 Bearer token，同时保留旧版 localStorage（`token` / `codar-session` / `codar-auth`）兜底读取；捕获后校验身份、加密落盘并自动关闭浏览器；等待上限 5 分钟，可取消。
  - 粘贴 JWT 令牌（`eyJ…`），调 `GET /api/user/self` 校验身份后加密落盘。
  - 从本机 Codar 客户端导入：读取 `~/.codar/config.json`（`provider_profiles[].speedai.token`，解析失败时正则扫描全部 JWT），一次可导入多个账号并自动去重。
  - 手动导入：接受纯文本或 JSON，可一次含多条 JWT。
  - 最多 20 个账号，可轮换或指定当前账号，凭据以 AES-256-GCM 加密落盘。
- **令牌续期**：JWT 剩余有效期不足 10 分钟（对话或刷新额度前）或保活触发时调用 `POST /v1/token/refresh` 换新；上游 401 标记账号会话失效（15 分钟冷却，避免重复报错）并返回 `login_required`。
- **模型暴露规则**：目录来自公开接口 `GET /v1/codar/models`（启动后台拉一次，可手动刷新，结果随状态缓存），过滤 `_` 开头的隐藏项，统一暴露为 `codar/<model>`；条目带 `context_window` / `max_tokens` / `protocol`。
- **额度与签到**：额度 `POST /v1/gettoken`（`agent_token` / `token` / `rewrite_token`），失败（非 401/网络错误）回退 `POST /v1/agent/balance` 的 `agent_balance`，账号卡片展示「积分」；签到先查 `POST /v1/daily-sign/status`，上游今日已签时账号状态记 `done`、文案「今日已签到」（签到日志仍记 `skipped` 表示本次未领取；升级前遗留的 `skipped + 今日已签到` 记录在账号视图归一为已签），未签才提交 `POST /v1/daily-sign` 拿 `granted` / `expire_at` / `agent_balance` 并立即刷新额度；手动签到支持单账号与全部账号，每日自动签到按北京时间到点后每账号每天最多一次，事件写入总览「平行渠道签到记录」。
- **对话**：上游原生 OpenAI 兼容，`/v1/chat/completions` 去掉 `codar/` 前缀后原样转发到 `api.claw.speedai.com/v1/chat/completions`（模型名还原为上游 ID），响应经通用中继透传（SSE 字节流原样，JSON 改写回请求的模型名）；支持 `stream`、`tools`/`tool_calls` 与上游透传的全部参数。
- **设置项**：`rotate`（轮换）、`autoCheckin`（每日自动签到）、`checkinHour`（0–23，默认 9）、`keepaliveEnabled`（保活，默认关闭）、`keepaliveRefreshSec`（保活间隔 120–7200 秒，默认 1800）。指定账号会自动停止轮换；保活开启后按间隔调用 `/v1/token/refresh` 强制换新 JWT 并刷新积分缓存。
- **状态目录**：`<CODEARTS2API_HOME>/codar`；凭据以 AES-256-GCM 加密存于 `accounts[].credsEnc`（AAD 为 `codar:<账号 id>`），主密钥在 `<dataDir>/secret.key`（可用 `CODAR_SECRET_KEY` 指定）；模型目录缓存写在 state.json 的 `extra.models`。备份子结构 `codar`，导出的 `format` 为 `codar/accounts`。
- **管理接口**（`/admin/api/codar`）：`GET /endpoint`、`GET /system`、`GET /settings`、`PUT /settings`、`GET /accounts`、`POST /accounts/import`、`POST /accounts/import-local`、`POST /login/start`、`GET /login/poll`、`POST /login/cancel`、`POST /accounts/:id/checkin`、`POST /checkin`、`GET /models`、`POST /models/refresh`、`POST /models/visibility`、`GET /export`、`POST /import`，以及通用账号操作（改名/启停/删除/刷新/测试/指定当前账号）。

#### AtomCode 概览（自包含）

- **协议来源**：参考 `aqiu817/magpie-atomcode` 在 `src/modules/atomcode/` 内置实现，不依赖上游插件网关、不要求本机安装 AtomCode 客户端。
- **上游服务**：OAuth 登录代理 `https://acs.atomgit.com`（`GET /auth/login?provider=atomgit`、`GET /auth/check?state=`、`GET /auth/token?state=`、`POST /oauth/refresh`）；CodingPlan REST `https://api.gitcode.com/api/v5`（`GET /coding-plan/status-v2`、`GET /models-v2?plan_type=`、`POST /claim-v2`）；对话网关 `https://llm-api.atomgit.com/v1/chat/completions`。
- **登录 / 凭据**（管理页 `/atomcode` 的登录弹窗）：浏览器 OAuth 授权（服务端代理发起登录并轮询状态，完成后换取令牌；授权页由服务端用独立临时 profile 的浏览器窗口打开，不复用日常浏览器会话，可连续登录多个不同 AtomGit 账号，完成/取消/过期/关闭渠道时自动关闭窗口），或手动导入含 `accessToken`（`access`）/ `refreshToken`（`refresh`）/ `uid` 的 JSON（缺 `uid` 拒绝，因为签名盐必需）；每账号持久化一个 UUID `sessionId` 作为 `x-atomcode-session-id`；凭据以 AES-256-GCM 加密落盘（AAD 为 `atomcode:<账号 id>`）。
- **令牌续期**：过期前 5 分钟自动刷新（按账号单飞去重，避免并发刷新导致 refresh_token 轮换失效）；上游 400/401/403 判定会话失效并进入 15 分钟冷却；对话返回 401/403 时提示重新登录。
- **版本号跟踪**：UA `atomcode/<ver>`、`X-AtomCode-Ver` 与签名盐三处共用同一版本号；从 `raw.atomgit.com/.../Cargo.toml` 的 `[workspace.package].version` 获取（12h TTL，失败后 5 分钟静默重试，永不阻塞对话），可用 `ATOMCODE_CLIENT_VERSION` 覆盖。
- **模型暴露规则**：目录来自 `GET /models-v2?plan_type=`（按当前套餐档位），过滤空名、`plan_available === false` 与 `deprecated` 条目，key 清洗 `[^A-Za-z0-9._-] → _`，真实 `display_model_name` 存 `rawId`，统一暴露为 `atomcode/<key>`；模型条目带 `context_window` / `max_tokens` / `vision` / `reasoning_effort_levels`；目录缓存 10 分钟（按账号、inflight 去重）并持久化到 `extra.models` / `extra.modelsAt`，未登录或拉取失败时回退内置兜底模型（`qwen3.8-27b`、`glm5.3-flash`）。
- **额度与签到**：额度来自 `status-v2` 的 `codingplan_free` 与 `rate_limit_windows`（允许超 100%），账号卡片展示「额度」= 主窗口 `{remaining: call_limit - calls_used, total: call_limit}`，完整多窗口保留在 `account.usage`；「签到」即领取套餐：`planNeedsClaim(status)` 为 false 时直接记 `skipped` 不发请求，需要时按 Max→Pro→Lite 调用 `POST /claim-v2 {plan_type}` 幂等领取；手动签到支持单账号与全部账号，每日自动签到按北京时间到点后每账号最多一次，事件写入总览「平行渠道签到记录」。
- **对话与签名**：请求体改写为真实模型 id 后只 `JSON.stringify` 一次，签名与发送共用同一 body 字符串；头含 `authorization`、`user-agent`、`accept-encoding: identity`、`X-AtomCode-Sig/Ts/Nonce/Alg/Ver` 与 `x-atomcode-session-id`；签名算法 `atomcode-signing-v1`（HKDF-SHA256 派生密钥，salt 含 uid/小时/token 哈希/版本哈希，canonical 逐行拼接版本/方法/路径/时间戳/nonce/body 哈希）；`base_url` 只信 `llm-api.atomgit.com` / `api-ai.gitcode.com` 白名单（禁止跳转），否则回退默认网关；流式/非流式响应经通用中继透传；`ATOMCODE_MASTER_KEY` 可覆盖内置签名主密钥。
- **每日模型名校验**：已接入通用每日校验——每天首次对话刷新一次目录并核对模型名，对不上回 400 并给近似建议，目录为空不误判。
- **设置项**：`rotate`（轮换）、`autoCheckin`（每日自动签到）、`checkinHour`（0–23，默认 9）、`keepaliveEnabled`（保活，默认关闭）、`keepaliveRefreshSec`（保活间隔，默认 1800）、`autoClaim`（签到自动领取套餐，默认开）。指定账号会自动停止轮换。
- **状态目录**：`<CODEARTS2API_HOME>/atomcode`；凭据以 AES-256-GCM 加密存于 `accounts[].credsEnc`，主密钥在 `<dataDir>/secret.key`（可用 `ATOMCODE_SECRET_KEY` 指定）；模型目录与校验日期写在 state.json 的 `extra.models` / `extra.modelsAt` / `extra.lastModelCheckDay`。备份子结构 `atomcode`，导出的 `format` 为 `atomcode/accounts`。
- **管理接口**（`/admin/api/atomcode`）：`GET /endpoint`、`GET /system`、`GET/PUT /settings`、`GET /accounts`、`POST /accounts/import`、`POST /login/start`、`GET /login/poll`、`POST /login/cancel`、`POST /accounts/:id/checkin`、`POST /checkin`、`GET /models`、`POST /models/refresh`、`POST /models/visibility`、`GET /export`、`POST /import`，以及通用账号操作（改名/启停/删除/刷新/测试/指定当前账号）。

#### Meoo 概览（自包含）

- **协议来源**：参考 `meoo2api` 在 `src/modules/meoo/` 内置实现，不依赖上游插件网关。
- **上游服务**：`https://meoo.com`（设备码、身份、个人 AK、积分、项目与云服务、签到）；对话与模型目录默认 `https://api.meoo.host/meoo-ai/compatible-mode/v1`；均可用 `MEOO_API_BASE` / `MEOO_AI_BASE` 环境变量或 `createMeoo({ apiBase, aiBase })` 覆盖。
- **登录 / 凭据**（管理页 `/meoo` 的登录弹窗）：设备码授权（`POST /api/v1/cli/auth/session` 取 `sessionId`，打开 `https://meoo.com/cli/login?session_id=<sid>`，服务端约 1s 轮询 `GET /api/v1/cli/auth/session/<sid>`，`approved` 后一次性消费个人 AK 建号并缓存终态，`expired`/`denied` 明确提示）；也支持手动导入 Cookie（`/api/v1/user/me` 识别）、个人 AK（`meoo_ak_…`，`/open/v1/cli-compat/account/identity` 识别）或凭据 JSON，纯文本可多行批量。
- **开通流程**：Cookie 可创建个人 AK（`POST /api/v1/user/api-keys`，13 个 scopes）；个人 AK 创建项目 `POST /open/v1/cli-compat/projects`（`type:"create-desktop"`，先落盘 `projectId`）→ 开通云服务 `POST .../projects/<id>/cloud`（200/201/409 成功；`QUOTA_EXCEEDED` 时只读查找本人云服务已启用且 `ak_status=="active"` 的可复用项目，最多检查 10 个）→ 读 `/cloud/environment` 的 `meooProjectApiKey`（失败最多重试 5 次、间隔 2 秒）。个人 AK 与 Cookie 生命周期独立：仅 401/403 标记凭据失效，超时/429/5xx/坏 JSON 不误判；项目 AK 失效时清空并在下次分配时用个人 AK 重新换取。
- **账号池**：凭据整体 AES-256-GCM 加密存于 `accounts[].credsEnc`（AAD `meoo:<账号 id>`），主密钥在 `<dataDir>/secret.key`（可用 `MEOO_SECRET_KEY` 指定）；按 userId 去重，重复登录只更新凭据；支持启用/停用/改名/删除/刷新积分/连通性测试/指定当前或轮换；冷却：余额不足 30 分钟、软冷却 60s（429/5xx）、硬冷却 900s（401/403）。
- **签到**：`GET /api/mc/entitlement/init`（Cookie + 网页 Referer/UA），`dailyLoginSkipReason=ALREADY_GRANTED_TODAY` 记为 `done` + 日志 `skipped`，成功累计积分与次数；按北京时间每账号每天最多累计一次；401/403 标记 Cookie 失效；仅 Cookie 账号支持签到；事件写入总览「平行渠道签到记录」。
- **模型目录**：内置模型（qwen3.8-flash/max、qwen3.7-max/plus、deepseek-v4.1-flash-1017、deepseek-v4-pro-0813、deepseek-v4-flash-0731、glm-5.2-fast-preview、glm-5.2）与上游 `GET /models`（项目 AK）并集，默认别名（deepseek/qwen/glm 常见写法，可设置覆盖）同时作为可请求入口暴露，统一 `meoo/<model>`；5 分钟缓存，失败保留上次成功目录并退避 30 秒；支持刷新、逐个隐藏与每日模型名校验（按别名解析后的目标名比对，目录为空不误判）。
- **对话**：`POST {aiBase}/chat/completions`，Bearer 项目 AK；请求整形（别名替换、`max_completion_tokens`→`max_tokens` 且无 `max_tokens` 时迁移、可补 `defaultMaxTokens`、非流式删 `stream_options`、`n=1`、流式强制 `stream_options.include_usage=true` 并按客户端是否请求过滤 usage 帧）；每次最多尝试 4 个不同可用账号，仅写出响应前对 401/403/429/502/503 与余额不足换号，写出后不换号（流内 error）；全部失败返回 503 `no_available_key`；错误脱敏 `meoo_ak_` / `meoo_project_` 与 Cookie 片段。
- **设置项**：`rotate`、`autoCheckin`、`checkinHour`（0–23）、`keepaliveEnabled`、`keepaliveRefreshSec`（60–86400）、`selectedAccountId`、`requestTimeoutSeconds`（5–900，默认 180）、`defaultMaxTokens`、`cooldownSec`（默认 60）、`hardCooldownSec`（默认 900）、`aliases`。
- **状态目录**：`<CODEARTS2API_HOME>/meoo`；备份子结构 `meoo`，导出 `format` 为 `meoo/accounts`。
- **管理接口**（`/admin/api/meoo`）：`GET /endpoint`、`GET /system`、`GET/PUT /settings`、`GET /accounts`、`POST /accounts/import`、`POST /login/start`、`GET /login/poll`、`POST /login/cancel`、`POST /accounts/:id/checkin`、`POST /checkin`、`GET /models`、`POST /models/refresh`、`POST /models/visibility`、`GET /export`、`POST /import`，以及通用账号操作（改名/启停/删除/刷新/测试/指定当前账号）。

#### Capy 概览（自包含）

- **协议来源**：参考 [`Leonhart999/capy2api`](https://github.com/Leonhart999/capy2api)（Capy 桌面端 0.10.0 逆向协议）在 `src/modules/capy/` 内置实现，不依赖上游插件网关。
- **上游服务**：Clerk `https://clerk.capy.ai`（登录与 session JWT 换取）、业务 API `https://api.capy.ai/app/*`、公开 API `https://api.capy.ai/api/v1/*`（org API Key `capy_…`）、设备隧道 `wss://device-tunnel-production.cloud.capy.ai/tunnel`（`capyd_…`）；可用 `CAPY_CLERK_API` / `CAPY_API_BASE` / `CAPY_TUNNEL_URL` 或 `createCapy({ clerkBase, apiBase, tunnelUrl })` 覆盖。
- **登录 / 凭据**（管理页 `/capy` 的登录弹窗）：**网页登录**（推荐）：服务端用独立临时 profile 拉起 Chrome/Edge 打开 `https://capy.ai/sign-in`，经 CDP `Network.getAllCookies` 自动抓取 `capy.ai` / `clerk.capy.ai` 域的 `__client`（client token）与 `__session` Cookie，解析活跃 session（`__session` / client token 声明 → 否则 FAPI `GET /v1/client`），换取 session JWT 并 `/app/me` 校验后落盘（自动签发 API Key、绑定并上线设备隧道；可连续登录多个账号，也可对已有账号「更新 Cookie」，身份不匹配拒绝覆盖）；也支持邮箱 + 密码（Clerk 两步 form 登录：`POST /v1/client/sign_ins` → `POST /v1/client/sign_ins/{sia}/attempt_first_factor`，登录调用不带 `Origin`，轮换后的 client JWT 从响应头取）、邮箱验证码（`POST /login/start {mode:"email_code"}` 发码 → `POST /login/sms/verify {code}`）与手动导入 Clerk 凭据 JSON（兼容 `capy2api -dump` 的 `uid` / `session_id` / `client_jwt` / `org_ids` / `device_id`）。仅 `capy_` API Key 无法建线程，导入会被拒绝。
- **渠道代理**（同 KroWork 国际版）：设置页「代理」卡片支持 HTTP / HTTPS / SOCKS5 / SOCKS5H（可带用户名密码、预设本地端口），可保存（`PUT /settings { proxy }`）、「测试连接」（`POST /proxy/test`，经代理 GET `apiBase/`，任何 <500 的响应视为链路成功）；启用后 Clerk 登录、业务 API、公开 SSE、设备隧道（自实现 WebSocket 客户端经 `openProxyTunnel` 建 CONNECT/SOCKS5 隧道）与网页登录浏览器窗口（`--proxy-server`）全部走代理；保存代理后自动重建隧道让新出口立即生效，关闭后恢复直连。
- **会话与设备**：session JWT 约 60 秒有效，`POST /v1/client/sessions/{sid}/tokens`（Cookie `__client=<clientJwt>` + `Origin: capy://app`）换取并缓存/预热；登录/刷新时自动签发 org API Key（`POST /app/orgs/{org}/api-keys`），若账号尚无设备则走绑定码流程（`POST /app/devices/code` → `.../code/approve` → `.../code/poll`）创建并保存 `deviceId` / `capyd_` 令牌。
- **设备隧道**：`src/modules/capy/tunnel.ts` 用 node:https upgrade 实现的最小 RFC 6455 WebSocket 客户端；每账号一条隧道，`hello` → `session-config` → `workspaces-changed` + `ready`，应答 `ping` 与机器 RPC（`worktree_ensure`/`worktree_list`/`volume_*`/`read`/`write`/`edit`/`file_read`/`file_write`，全部沙箱在 `<状态目录>/worktrees/<账号 id>`；`bash` 固定不可用）。线程绑定该在线设备，隧道断开时自动退避重连。
- **模型目录**：免费模型双源合并——`/app/models` 里 `auth==="capy"` 且 `pricing.input==0 && pricing.output==0`（`pricing` 为 null 不算免费）+ `/app/orgs/{org}/models/routing` 里 `ticked` 且 `entryId` 以 `-ads` 结尾的广告支持免费模型；目录按账号/地区动态发现，统一 `capy/<model ID>`；目录为空时对话 fail-closed 返回 503，非目录内模型返回 403 `model_not_allowed`；支持刷新、逐个隐藏与每日模型名校验。账号缺少组织 id / 设备 / API Key（例如登录时 `/app/organizations` 瞬时失败留下的半配置状态）时，「刷新模型」会先自动刷新账号自愈（重试拉组织 → 绑定设备 → 签发 API Key）再拉目录；仍然失败时返回可读错误（不再静默返回空列表）。
- **对话**：新会话走 `POST /app/orgs/{org}/jams`（客户端生成 `jamId`/`requestId` + 绑定 `deviceId`），暖会话按历史摘要血缘复用同一 jam 只发新增输入；优先用 org API Key 走公开 SSE（`GET /api/v1/threads/{id}/stream`，累加器对齐 `assistant` / `transcript` 帧），失败或无 Key 时回退 `/app/.../events` 轮询（识别 `message_user` final/needs_you 终态、正文块与 message_user 跨事件去重、`error`/`control.stop`/`failed` 判定）；`tools` 通过 `capy_tool_call(s)` JSON envelope 桥接（schema 校验 + 失败单次纠正重试，仍失败 422 `invalid_tool_call`）；`reasoning_effort` 映射到 `reasoningMode`；多账号失败切换（401/403 硬冷却 900s、429/5xx/设备离线软冷却 60s、请求级错误不换号）。
- **设置项**：`rotate`、`selectedAccountId`、`requestTimeoutSeconds`（5–900，默认 60）、`turnTimeoutSeconds`（30–1800，默认 180）、`maxPromptChars`（默认 120000）、`keepaliveEnabled`（默认开）、`keepaliveRefreshSec`（60–86400，默认 1800）、`proxy`（渠道级代理，`{ enabled, type, host, port, username, password }`）。Capy 没有每日签到活动（不支持签到）。
- **状态目录**：`<CODEARTS2API_HOME>/capy`；凭据以 AES-256-GCM 加密存于 `accounts[].credsEnc`（AAD `capy:<账号 id>`），主密钥在 `<dataDir>/secret.key`（可用 `CAPY_SECRET_KEY` 指定）；模型目录缓存写在 `state.json` 的 `extra.catalog`。备份子结构 `capy`，导出 `format` 为 `capy/accounts`。
- **管理接口**（`/admin/api/capy`）：`GET /endpoint`、`GET /system`、`GET/PUT /settings`、`POST /proxy/test`、`GET /accounts`、`POST /accounts/import`、`POST /accounts/:id/cookie/start` / `GET .../cookie/poll` / `POST .../cookie/cancel`、`POST /login/start`、`GET /login/poll`、`POST /login/cancel`、`POST /login/sms/send`、`POST /login/sms/verify`、`GET /models`、`POST /models/refresh`、`POST /models/visibility`、`GET /export`、`POST /import`，以及通用账号操作（改名/启停/删除/刷新/测试/指定当前账号）。

#### Freecode 概览（自包含）

- **协议来源**：参考 [`c1660181647-hash/freecode2api`](https://github.com/c1660181647-hash/freecode2api) 在 `src/modules/freecode/` 内置实现，不依赖上游插件网关。
- **上游服务**：网页与业务 API `https://freecode.sh`、登录态校验 `https://auth.freecode.sh`（可用 `FREECODE_AUTH_BASE` / `FREECODE_ORIGIN` / `FREECODE_WS_BASE` 覆盖）；凭据为 Cookie `__Secure-freecode.session_token`（Better Auth），响应里的续期 `Set-Cookie` 会自动吸收并防抖回写。
- **登录 / 凭据**（管理页 `/freecode` 的登录弹窗）：网页登录（服务端拉起独立临时 profile 浏览器打开 `https://freecode.sh`，CDP 自动抓取会话 Cookie 并校验后落盘，可连续登录多个账号或对已有账号更新 Cookie）；粘贴导入支持裸会话令牌、原始 Cookie 头、cURL（bash/cmd）、Cookie-Editor JSON 数组与凭据 JSON，自动补齐 Cookie 名并按 `/api/auth/get-session` 验活。最多 20 个账号，按 userId 去重，重复登录只更新凭据。
- **账号池与额度**：支持启用/停用/改名/删除、刷新额度与探活、指定当前账号或多账号轮换；账号卡片展示今日用量比例与重置时间、累计消息/Token、云项目每日时长（耗尽自动冷却到重置时间）、存储占用与会话有效期；定时保活按间隔校验会话与吸收续期 Cookie；存储占用达到阈值自动清理 API 自有云端项目（`api-workspace` 或 scratch，跳过暖项目）。
- **模型目录**：`/api/workspace/funded-models?launches=1`（600s 缓存，失败回退兜底模型 `free`/`gemini-neon`/`muse-ember`/`freecode-desktop`），统一暴露为 `freecode/<model>`；支持手动刷新、逐个隐藏与模型别名映射（`settings.modelAliases`，别名与 `*` 通配都暴露为可调用入口），每日首次对话校验模型名并给出近似建议。
- **对话**：REST 提交 prompt + WebSocket 只收事件（内置最小 RFC 6455 客户端；每片独立连接，`snapshot`/`ready` 门控，`delta` 增量按消息与类型合并，`idle`/`taskTurn` 终态判定），输出 OpenAI Chat Completions SSE/JSON 与 OpenAI Responses API（`/v1/responses`，含 Codex `custom`/`local_shell`/`shell` 工具与命名 SSE 事件），支持思考内容与真实用量统计（`input+cacheRead+cacheWrite` → `prompt_tokens`，`output` → `completion_tokens`，`reasoning` → `reasoning_tokens`）；`tools` 通过 `<<<RELAY>>>` 文本中继桥接（兼容 legacy `functions`/`function_call`、legacy `<tool_call>`、JSON 代码围栏与半截标签流式解析），历史工具消息与旧回复都能回放；超长上下文按字符上限分片（`maxPromptChars` 默认 15500、`maxPromptChunks` 默认 24，中间片强制 ACK，可配 `truncate` 或 `reject`）；默认 `useScratchProject=true`、`resetChatPerRequest=true`、`pluginsMode=empty` 与参考实现一致；单账号 FIFO 串行排队，多账号按错误分类冷却并自动切换（鉴权失效 3600s、额度耗尽到重置时间、限流 `Retry-After`、繁忙 10s、项目上限 1800s、代理拦截 `vpn_blocked` 600s、临时异常 30s），繁忙/网络失败同账号退避重试，项目上限先自愈清理再重试，404 或 `project not found` 自动重建暖项目，子对话创建失败回退项目主对话；客户端断开时取消上游回合。
- **渠道代理**：设置页支持 HTTP / HTTPS / SOCKS5(5H) 代理与测试连接；启用后 REST（`fetchViaProxy`）、WS 事件流（`openProxyTunnel` + 手工 upgrade）与浏览器登录窗口（`--proxy-server`）统一走代理。
- **签到**：上游没有签到活动，手动/自动签到如实标记为不支持（`supportsCheckin: false`）。
- **设置项**：`rotate`、`selectedAccountId`、`requestTimeoutSeconds`、`generationTimeoutSeconds`、`maxPromptChars`、`longPromptMode`（`chunk`/`truncate`/`reject`）、`maxPromptChunks`、`pluginsMode`、`useScratchProject`、`resetChatPerRequest`、`autoCleanStoragePercent`、`keepaliveEnabled`、`keepaliveRefreshSec`、`queueWaitSeconds`、`serializePerAccount`、`maxAccountRetries`、`modelAliases`、`proxy`。
- **状态目录**：`<CODEARTS2API_HOME>/freecode`；凭据以 AES-256-GCM 加密存于 `accounts[].credsEnc`（AAD `freecode:<账号 id>`），主密钥在 `<dataDir>/secret.key`（可用 `FREECODE_SECRET_KEY` 指定）。备份子结构 `freecode`，导出 `format` 为 `freecode/accounts`，支持合并（按 userId）与替换导入。
- **管理接口**（`/admin/api/freecode`）：`GET /endpoint`、`GET /system`、`GET/PUT /settings`、`POST /proxy/test`、`GET /accounts`、`POST /accounts/import`、`POST /accounts/:id/cookie/start` / `GET .../cookie/poll` / `POST .../cookie/cancel`、`GET /models`、`POST /models/refresh`、`POST /models/visibility`、`GET /export`、`POST /import`，以及通用账号操作（改名/启停/删除/刷新/测试/指定当前账号）。

#### astudio2 概览

- **登录**：微信扫码登录（`POST /login/qr` 取二维码 → `POST /login/qr/poll` 轮询扫码状态，同一微信绑定多个账号时传 `accountId` 选定，成功后自动换取 modelBearer 并建号）、手机号 + 短信验证码（先 `GET /login/geetest` 取风控参数），也支持导入已有凭据；
- **账号池**：刷新状态、探活（`test`）、签到（`checkin` / `checkin-all`）、领奖（`redeem`）、
  保活（`keepalive`）；签到先查北京时间当日积分流水（`points/details`）确认「每日登录」GRANT 是否已入账，
  已入账则跳过领取动作并如实记录，未入账才 `init-app` + 关闭弹窗 + 下载/Beta 奖励，随后再查流水核对
  到账积分（流水接口不可用时以余额差值兜底）；客户端身份头（`clientVersion`/`studioVersion`/`X-Client-Type`/官方 UA）
  对齐桌面端 3.7.3（旧默认 3.4.4/3.7.1 自动迁移）；登录/刷新时用 `POST auth/bearer-token` 换发长效模型 JWT
  （失败回退 `bot/models/configs` 的 `api_key`），每个模型凭据首次推理前调一次额度中心迁移
  `billing-migration/api/migration/start`（幂等、失败静默）；
- **模型目录**：从上游拉取后落盘（过滤 `zhipu/*` 占位假模型，目录缺 `xdeepseek-flash-in` 时自动补位），
  可手动刷新（模型页「刷新模型目录」按钮 → `POST /models/refresh`）、逐个隐藏（`PATCH /models/<slug>`）；
- **请求链路**：`server/gateway/select.ts` 选号 → `repair.ts` 修请求体 → `responses.ts` 把
  Chat Completions 请求转成桌面端模型网关的 Responses 协议（`POST /model-gateway/v1/responses`）→
  `relay.ts` 把 Responses SSE/JSON 翻回 `chat.completion.chunk` / `chat.completion` + `usage.ts` 统计；
  非推理模型在 Responses 失败（404/405/400）时回退旧 `chat/completions`（优先用 configs 行内
  `base_url` + `api_key`）；`engine.ts` 负责换号重试、401 换发凭据与封禁账号（`API_KEY_DISABLED`）冷却；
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
> - [`Gyl1219/magpie-providers-hub`](https://github.com/Gyl1219/magpie-providers-hub)：桌面端 Responses 协议、Chat⇄Responses 转换、configs 行内 `base_url` + `api_key` 与 `zhipu/*` 假模型过滤的协议参考（2026-12）。
> - [`Johorion/magpie-astudio-full`](https://github.com/Johorion/magpie-astudio-full)：官方客户端身份头（3.7.3）、`auth/bearer-token` JWT 换发、目录补位与签到流水核对的协议参考（2026-12）。
> - [`leakmyname/magpie-astudio`](https://github.com/leakmyname/magpie-astudio)：额度中心迁移触发（`billing-migration/api/migration/start`）参考。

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
    ├── astron/         # 上游协议：client / session / accounts / catalog / qr-login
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

> AI生成
