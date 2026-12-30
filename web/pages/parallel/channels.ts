/** 平行渠道的前端描述。 */
export interface ParallelChannelUi {
  slug: string
  prefix: string
  title: string
  short: string
  description: string
  /**
   * 登录方式：oauth=浏览器授权；device=设备码；browser=本机浏览器抓令牌；local=从本机夸克导入；
   * credentials=账号密码；multi=账号密码/短信/API Key 多方式登录；paste=OAuth 授权码粘贴登录
   */
  login: "oauth" | "device" | "browser" | "local" | "credentials" | "multi" | "paste" | "inkstone" | "token" | "none"
  /** 登录弹窗里的说明 */
  loginHint: string
  /** 手动导入凭据的 JSON 示例 */
  manualHint: string
  checkin: boolean
  /** 每日签到状态存放在账号的哪个字段（checkin / reward） */
  checkinState: "checkin" | "reward" | ""
  /** 余额展示方式 */
  balance: "balance" | "credits" | "usage" | "none"
  balanceLabel: string
  idLabel: string
  /** device 登录是否需要用户填写门户地址（华为云 IAM 为 true；Meoo 直接发起设备码授权）。 */
  devicePortal?: boolean
  /** 账号操作栏是否提供「补充 Cookie / 更新 Cookie」（浏览器网页登录自动抓取 + 手动粘贴）。 */
  cookieLogin?: boolean
  /** 需要在界面展示的设置项 */
  settings?: (
    | "rotate"
    | "autoCheckin"
    | "checkinHour"
    | "strategy"
    | "userDataDir"
    | "autoRefreshMinutes"
    | "requestTimeoutSeconds"
    | "baseUrl"
    | "apiKey"
    | "keepaliveEnabled"
    | "keepaliveRefreshSec"
    | "autoRelogin"
    | "gatewayRelayKey"
    | "dshIdentityRewrite"
    | "identityFirstLineFill"
    | "restrictedRequestBlock"
    | "longPromptMode"
    | "maxPromptChars"
    | "maxPromptChunks"
    | "pluginsMode"
    | "useScratchProject"
    | "resetChatPerRequest"
    | "autoCleanStoragePercent"
    | "maxAccountRetries"
    | "queueWaitSeconds"
    | "serializePerAccount"
    | "generationTimeoutSeconds"
    | "modelAliases"
    | "capyToolsMode"
    | "capyRealtimeEnabled"
    | "capyAllowBash"
    | "capyBashTimeoutSeconds"
    | "capyTurnBehavior"
    | "capyStall"
    | "capyCompact"
    | "capyPrewarm"
    | "capySession"
  )[]
  /** 侧栏副标题 */
  railSub: string
  /** 账号页提示文案 */
  accountHint: string
  /** 模型页提示文案 */
  modelHint: string
  /** 设置页提示文案 */
  settingsHint?: string
  /** 设置页是否展示「会话-账号强制绑定」说明与清空绑定按钮（目前仅 Codar）。 */
  sessionBinding?: boolean
  /** 设置页是否展示代理配置卡片（目前仅 KroWork 国际版）。 */
  proxy?: boolean
  /** 外接服务桥接渠道（如 TeleAgent 经 Agent2API）：账号由上游服务管理，界面隐藏账号/登录。 */
  bridge?: boolean
}

export const PARALLEL_CHANNELS: Record<string, ParallelChannelUi> = {
  kroworkcn: {
    slug: "kroworkcn",
    prefix: "KroWorkcn",
    title: "KroWork 国内版",
    short: "KR",
    description:
      "KroWork 国内版平行渠道：模型以 KroWorkcn/ 前缀暴露，支持 OAuth 登录、余额查询与每日积分签到，不经过上游网关。",
    login: "oauth",
    loginHint:
      "点击「开始授权」后在打开的 KroWork 页面完成登录（回调 http://127.0.0.1:17321/callback），登录完成后弹窗会自动关闭。",
    manualHint: '{"idToken":"eyJ...","refreshToken":"...","userId":"...","deviceId":"..."}',
    checkin: true,
    checkinState: "checkin",
    balance: "balance",
    balanceLabel: "积分",
    idLabel: "用户 ID",
    settings: ["rotate", "autoCheckin", "checkinHour"],
    railSub: "KroWork 国内版 · OAuth 登录",
    accountHint:
      "支持浏览器 OAuth 授权登录，也可手动导入 ID Token；重复登录可添加多个账号（同一用户会更新凭据）。凭据到期会尝试用 refresh_token 自动续期。",
    modelHint:
      "模型目录来自 KroWork /config/model-map；不同模型按 provider_type 走 chat / responses / messages 上游协议。",
    settingsHint:
      "保存后立即生效。未开启轮换时固定使用当前账号；指定账号（设为当前）会自动停止轮换。每日自动签到按北京时间到点后执行，每账号每天最多领取一次。",
  },
  krowork: {
    slug: "krowork",
    prefix: "KroWork",
    title: "KroWork 国际版",
    short: "KG",
    description: "KroWork 国际版平行渠道：模型以 KroWork/ 前缀暴露，账号与积分独立于国内版，不经过上游网关。",
    login: "oauth",
    loginHint:
      "点击「开始授权」后在打开的 KroWork 国际版页面完成登录（回调 http://127.0.0.1:17321/callback），登录完成后弹窗会自动关闭。",
    manualHint: '{"idToken":"eyJ...","refreshToken":"...","userId":"...","deviceId":"..."}',
    checkin: false,
    checkinState: "",
    balance: "balance",
    balanceLabel: "积分",
    idLabel: "用户 ID",
    settings: ["rotate"],
    proxy: true,
    railSub: "KroWork 国际版 · OAuth 登录",
    accountHint:
      "支持浏览器 OAuth 授权登录，也可手动导入 ID Token；重复登录可添加多个账号（同一用户会更新凭据）。凭据到期会尝试用 refresh_token 自动续期。",
    modelHint:
      "模型目录来自 KroWork 国际版 /config/model-map；不同模型按 provider_type 走 chat / responses / messages 上游协议。",
    settingsHint:
      "保存后立即生效。未开启轮换时固定使用当前账号；指定账号（设为当前）会自动停止轮换。国际版账号与积分独立于国内版。",
  },
  kbot: {
    slug: "kbot",
    prefix: "KBot",
    title: "夸克 KBot",
    short: "KB",
    description:
      "夸克 KBot 平行渠道：模型以 KBot/ 前缀暴露，凭据可从本机夸克浏览器读取（含内核 CDP 采集），也支持手动导入。",
    login: "local",
    loginHint:
      "点击「从本机夸克导入」读取本机夸克浏览器的 KBot 登录凭据；缺少签名材料时会自动启动夸克内核采集（需要已安装夸克）。也可在手动导入里粘贴另一个账号的凭据。",
    manualHint: '{"nickname":"...","userId":"...","utdId":"...","kpsWg":"...","signWg":"...","vcode":"..."}',
    checkin: false,
    checkinState: "",
    balance: "usage",
    balanceLabel: "额度",
    idLabel: "KBot UID",
    settings: ["userDataDir", "autoRefreshMinutes", "requestTimeoutSeconds"],
    railSub: "夸克 KBot · 本机导入",
    accountHint:
      "凭据来自本机夸克浏览器数据目录，或手动粘贴凭据 JSON；可导入多个账号并在账号池里点击「设为当前」切换。请求会带夸克签名头。上游没有签到接口，只支持额度查询与自动刷新。",
    modelHint: "模型目录来自夸克 KBot /harness/models，自动过滤非对话模型与 browser-agent 模型。",
    settingsHint:
      "夸克 KBot 上游不提供签到接口，这里配置本机凭据目录、额度/模型自动刷新间隔与请求超时。保存后立即生效。",
  },
  quwork2: {
    slug: "quwork2",
    prefix: "QuWork2",
    title: "QuWork",
    short: "QW",
    description: "QuWork 平行渠道：模型以 QuWork2/ 前缀暴露，支持网页登录抓取令牌、多账号轮换、积分查询与每日签到。",
    login: "browser",
    loginHint:
      "点击「网页登录」后会拉起独立浏览器窗口并打开 QuWork 登录页，完成登录后保持窗口打开等待服务自动抓取令牌。",
    manualHint: '{"llmToken":"...","accessToken":"可选","userId":"可选","name":"账号名"}',
    checkin: true,
    checkinState: "reward",
    balance: "credits",
    balanceLabel: "积分",
    idLabel: "用户 ID",
    settings: ["rotate", "autoCheckin", "checkinHour", "strategy"],
    railSub: "QuWork · 网页登录",
    accountHint:
      "支持网页登录自动抓取令牌，也可手动导入模型令牌（llmToken）与可选 accessToken（查询积分/签到需要）；可重复登录添加多个账号（同一用户会更新凭据）。账号池里可指定当前账号或开启多账号轮换。",
    modelHint: "模型目录来自 QuWork /v1/models，自动过滤非对话模型；对话请求直通 /chat/completions。",
    settingsHint:
      "保存后立即生效。指定账号后固定使用该账号并停止轮换；仅网页登录账号（含 accessToken）支持积分与签到；每日自动签到按北京时间到点后核对，每账号每天最多尝试一次。",
  },
  teleagent: {
    slug: "teleagent",
    prefix: "teleagent",
    title: "TeleAgent",
    short: "TA",
    description:
      "TeleAgent 自包含平行渠道：账号密码登录（自动过滑块）、每日自动/手动签到、云电脑实例保活与自愈，对话直连云端 sapi（两步 HMAC 签名），统一以 teleagent/ 前缀暴露并兼容 teleagnet/；不依赖 Agent2API 或本机 TeleAgent 客户端。",
    login: "credentials",
    loginHint:
      "输入 TeleAgent 账户与密码登录：自动识别滑块验证码，换取 operationToken 后加密保存。勾选「记住密码」后会话失效会自动重登；也可在「手动导入」里粘贴网页端 Cookie 中的 operationToken。",
    manualHint: '{"account":"账户（可选）","token":"operationToken（JWT）","name":"可选备注"}',
    checkin: true,
    checkinState: "checkin",
    balance: "balance",
    balanceLabel: "积分",
    idLabel: "账号",
    settings: [
      "rotate",
      "autoCheckin",
      "checkinHour",
      "keepaliveEnabled",
      "keepaliveRefreshSec",
      "autoRelogin",
      "gatewayRelayKey",
    ],
    railSub: "TeleAgent · 自包含渠道",
    accountHint:
      "账号密码登录（自动过滑块），凭据加密落盘；支持多账号轮换、会话失效自动重登、积分查询与每日签到。也可粘贴网页端 operationToken 导入。",
    modelHint:
      "内置 TeleAgent 官方模型目录（chat-pro / chat-flagship / chat-flash / xing4.1-preview / qwen4-max / kimi-k3.1-pro-a / deepseek-v4.1-flash-1214），统一暴露为 teleagent/<model>；图片输入仅 qwen4-max / kimi-k3.1-pro-a / deepseek-v4.1-flash-1214 支持。",
    settingsHint:
      "签到按北京时间到点后检查，每账号每天最多一次；保活每轮刷新实例活动信号并换票，关机/排队会自动拉起。勾选「记住密码」后 token 失效会自动重登。网关 Relay Key 留空使用官方内置值。独立启动可用 TELEAGENT_HOST / TELEAGENT_PORT / TELEAGENT_DATA_DIR / TELEAGENT_API_KEY / TELEAGENT_ADMIN_KEY 配置。",
  },
  catpaw: {
    slug: "catpaw",
    prefix: "catpaw",
    title: "CatPaw 妙手",
    short: "CP",
    description:
      "CatPaw（妙手）自包含平行渠道：网页登录抓取 passport 令牌，多账号轮换，积分查询、手动/自动签到与模型目录刷新；对话直连妙手网关（round/event/turn 状态机 + SSE），统一以 catpaw/ 前缀暴露。",
    login: "browser",
    loginHint:
      "点击「网页登录」后会在新标签页打开妙手登录页，完成登录后服务端自动轮询换取令牌并添加账号（页面可关闭）。也可在「手动导入」里粘贴 X-Passport-Token 或完整 auth.json。",
    manualHint: '{"token":"X-Passport-Token（也可粘贴完整 auth.json）","uid":"可选用户 ID","name":"可选账号名"}',
    checkin: true,
    checkinState: "checkin",
    balance: "balance",
    balanceLabel: "积分",
    idLabel: "妙手用户 ID",
    settings: ["rotate", "autoCheckin", "checkinHour"],
    railSub: "CatPaw 妙手 · 网页登录",
    accountHint:
      "支持网页登录自动换取令牌（passport poll-token），也可手动导入 accessToken 或 auth.json；可添加多个账号并开启轮换或指定当前账号。上游无每日签到活动，手动/自动签到会如实记录为「无需签到」；支持积分查询与模型目录刷新。",
    modelHint:
      "内置妙手静态模型表（longcat-2.0 / deepseek-v4-* / glm-5.3-* / kimi-k3 / minimax-m3 等），并可刷新账号专属目录（maas/model-types）；模型统一暴露为 catpaw/<model>。",
    settingsHint:
      "保存后立即生效。未开启轮换时固定使用当前账号；指定账号（设为当前）会自动停止轮换。每日自动签到按北京时间到点后检查，每账号每天最多记录一次。",
  },
  scnet: {
    slug: "scnet",
    prefix: "scnet",
    title: "SCNet 超算互联网",
    short: "SC",
    description:
      "SCNet（超算互联网）自包含平行渠道：支持账号密码（RSA 加密）/ 短信验证码 / API Key 多方式登录，登录后自动补齐团队账号与 Activity API Key，按模型聚合免费额度并在每日签到领取活动券；对话直连 api.scnet.cn（固定流式），统一以 scnet/ 前缀暴露。",
    login: "multi",
    loginHint:
      "三种登录方式任选：① 账号密码（密码经 RSA-512 加密提交，勾选「记住密码」可自动重登）；② 手机验证码（先发送再提交）；③ 直接填 sk- 开头的 API Key（仅对话与模型目录可用，无额度与签到）。桌面端加密会话文件无法导入。",
    manualHint: '{"apiKey":"sk-...","name":"可选备注"} 或纯文本 sk-… / 两行「账号↵密码」/ token: eyJ…',
    checkin: true,
    checkinState: "checkin",
    balance: "balance",
    balanceLabel: "额度",
    idLabel: "SCNet 账号",
    settings: ["rotate", "autoCheckin", "checkinHour"],
    railSub: "SCNet 超算互联网 · 多方式登录",
    accountHint:
      "支持账号密码 / 短信验证码 / API Key 登录，凭据加密落盘；可添加多个账号并指定当前或开启轮换。账号密码与短信登录的账号可查询额度、执行签到；仅 API Key 账号没有管理面会话，额度与签到请在超算互联网控制台操作。",
    modelHint:
      "模型目录来自 SCNet /api/llm/v1/models，统一暴露为 scnet/<model>；刷新时优先使用当前账号，失败会自动换下一个可用账号重试。",
    settingsHint:
      "保存后立即生效。未开启轮换时固定使用当前账号；指定账号（设为当前）会自动停止轮换。每日自动签到按北京时间到点后执行，先领 clientActivity 活动券，再尝试设备券；每账号每天最多一次，失败不影响对话。",
  },
  inkstone: {
    slug: "inkstone",
    prefix: "inkstone",
    title: "书生·端砚",
    short: "IS",
    description:
      "书生·端砚（InternInkStone）自包含平行渠道：支持 API Key、官方登录页（服务端拉起独立浏览器并自动捕获回调，内含手机验证码/账号密码/扫码）与粘贴 uaa-token/Cookie/账号 JSON 登录；客户端协议通道（uaa-token+ssoUid）与 API Key 通道（OpenAI 兼容）双通道统一，统一以 inkstone/ 前缀暴露，并额外暴露 SystemOne 决策模型 intern-decision-4b。",
    login: "inkstone",
    loginHint:
      "两种方式任选：①直接填 sk- 开头的 TokenPlan API Key（长期有效）；②使用官方登录页——服务端会拉起独立临时 profile 的浏览器窗口，在该窗口完成登录（手机验证码/账号密码/扫码，页面自带人机验证）后会自动捕获 ?code= 换取 uaa-token 并保存账号；自动捕获失败时也可把地址栏带 ?code= 的完整地址粘贴回来手动完成。也可在「手动导入」粘贴浏览器 Cookie（.openxlab.org.cn 的 uaa-token，eyJ 开头）或账号 JSON。",
    manualHint: '{"uaaToken":"eyJ...","apiKey":"sk-...","name":"可选备注"} 或纯文本 eyJ… / sk-… / uaa-token=…',
    checkin: true,
    checkinState: "checkin",
    balance: "credits",
    balanceLabel: "墨点",
    idLabel: "端砚 UID",
    settings: ["rotate", "autoCheckin", "checkinHour"],
    railSub: "书生·端砚 · API Key / 官方登录页",
    accountHint:
      "支持 API Key / 官方登录页 / 粘贴 uaa-token 登录，凭据加密落盘；可添加多个账号并指定当前或开启轮换。仅 API Key 账号没有管理面会话，无法查询墨点额度与领取每月免费墨点；对话默认 auto 模式：有可用 uaa-token 走客户端协议通道（单价更低），否则降级到 API Key 通道。",
    modelHint:
      "模型目录来自客户端通道/api/orbit/v1/local-agent/models或APIKey通道/v1/models，统一暴露为inkstone/<model>；并额外暴露SystemOne决策模型inkstone/intern-decision-4b（走/v1/systemone）。",
    settingsHint:
      "保存后立即生效。未开启轮换时固定使用当前账号；指定账号（设为当前）会自动停止轮换。每月免费墨点为官方幂等接口，按北京时间月份记录，每账号每月最多提交一次。",
  },

  phanthy: {
    slug: "phanthy",
    prefix: "phanthy",
    title: "PhanthyWork",
    short: "PW",
    description:
      "PhanthyWork（code.phanthy.com）自包含平行渠道：OAuth 2.1 + PKCE 粘贴授权码 / refresh_token / credentials.json 登录，自动注册桌面设备并换取推理票，支持积分钱包、每日登录积分签到与模型目录刷新；对话直连 /v1/messages（Anthropic 协议 + desktop-inference-v2 证明），统一以 phanthy/ 前缀暴露。",
    login: "paste",
    loginHint:
      "点击「重新打开授权页」后会新开独立临时 profile 的浏览器窗口，在 code.phanthy.com 完成登录后，把完成页地址（以 https://code.phanthy.com/oauth/code/success?code= 开头）或页面上的 code#state 粘贴回来点「完成登录」；每次授权都是独立会话，可连续登录多个不同账号。也可在「手动导入」里粘贴 refresh_token 或整个 credentials.json。",
    manualHint: '{"refresh_token":"...","clientProfile":"macos-arm64"} 或纯文本 refresh_token / 回跳网址 / code#state',
    checkin: true,
    checkinState: "checkin",
    balance: "balance",
    balanceLabel: "积分",
    idLabel: "Phanthy 账号",
    settings: ["rotate", "autoCheckin", "checkinHour", "keepaliveEnabled", "keepaliveRefreshSec"],
    railSub: "PhanthyWork · 授权码登录",
    accountHint:
      "支持 OAuth 授权码粘贴登录，也可手动导入 refresh_token / credentials.json；凭据加密落盘，自动维护桌面设备身份与推理票。每次授权使用独立浏览器窗口，可反复登录添加多个账号并指定当前或开启轮换（可同时保留多个待完成授权流程，按 state 自动匹配）。若账号已在官方桌面端绑定其它设备（409），对话不可用，但模型目录、额度与签到仍可用。",
    modelHint:
      "模型目录来自 PhanthyWork /api/phanthy_code/models，统一暴露为 phanthy/<model>；对话按模型协议转为 Anthropic /v1/messages 请求并输出 OpenAI 兼容流。",
    settingsHint:
      "保存后立即生效。未开启轮换时固定使用当前账号；指定账号（设为当前）会自动停止轮换。每日自动签到按北京时间到点后核对账单，只有当天未领取时才提交，每账号每天最多一次，失败不影响对话。保活默认关闭，开启后按间隔提前续期 access_token、维持桌面设备注册与推理票并刷新额度，避免长期不对话导致票过期；间隔越短越频繁，建议 1800 秒以上以免触发上游风控。",
  },
  codar: {
    slug: "codar",
    prefix: "codar",
    title: "Codar 科搭",
    short: "CD",
    description:
      "Codar（科搭）自包含平行渠道：点击「网页登录」拉起独立浏览器窗口打开 Codar 网页端（微信扫码 / 手机号）登录并自动抓取 JWT，也可粘贴 JWT 令牌或从本机 Codar 客户端导入账号，支持多账号轮换、积分查询、每日签到与 JWT 自动续期；上游原生 OpenAI 兼容，对话直连 api.claw.speedai.com，统一以 codar/ 前缀暴露。",
    login: "token",
    loginHint:
      "点击「网页登录（打开浏览器）」会拉起独立临时 profile 的浏览器窗口打开 Codar 网页端（codar-web.speedai.com），用微信扫码或手机号登录后自动抓取 JWT 并保存账号；也可粘贴 Codar JWT 令牌（eyJ 开头）校验身份，或点击「从本机 Codar 客户端导入」读取 ~/.codar/config.json 里的令牌。",
    manualHint: '{"token":"eyJ..."} 或直接粘贴纯文本 eyJ…（可多行，一次导入多个账号）',
    checkin: true,
    checkinState: "checkin",
    balance: "balance",
    balanceLabel: "积分",
    idLabel: "Codar 账号",
    settings: [
      "rotate",
      "autoCheckin",
      "checkinHour",
      "keepaliveEnabled",
      "keepaliveRefreshSec",
      "dshIdentityRewrite",
      "identityFirstLineFill",
      "restrictedRequestBlock",
    ],
    railSub: "Codar 科搭 · 网页登录 / JWT",
    sessionBinding: true,
    accountHint:
      "支持网页登录（服务端拉起独立浏览器窗口打开 Codar 网页端，微信扫码 / 手机号登录后自动抓取 JWT）、粘贴 JWT 令牌（校验 /api/user/self）与本机 Codar 客户端导入，凭据加密落盘；可添加多个账号并指定当前或开启轮换。上游返回 account_restricted 时账号会被标记受限并停止调度，需手动解除。JWT 到期前会自动调用 /v1/token/refresh 续期；每日签到按北京时间核对状态后再提交，已签则记为跳过。",
    modelHint:
      "模型目录来自 Codar /v1/codar/models（公开接口），统一暴露为 codar/<model>，带上下文窗口用于通用历史压缩；对话去掉前缀后转发到 /v1/chat/completions（上游原生 OpenAI 兼容），并按设置处理系统/开发者身份提示词。",
    settingsHint:
      "保存后立即生效。未开启轮换时固定使用当前账号；指定账号（设为当前）会自动停止轮换。身份提示词替换与首行随机填充默认开启，用于兼容 Codar 运行时身份。403 账号受限请求黑名单默认关闭，开启后相同请求内容不再发给任何账号，可手动清空。会话-账号强制绑定：同一会话只允许使用一个账号，新会话按轮换分配，已在某账号开始的会话被切到另一账号时直接 409 拒绝且不向上游发送任何消息；可在下方清空绑定。每日自动签到按北京时间到点后先查 /v1/daily-sign/status，未签才提交 /v1/daily-sign，每账号每天最多一次。保活默认关闭，开启后按间隔调用 /v1/token/refresh 换新 JWT 并刷新积分。",
  },
  atomcode: {
    slug: "atomcode",
    prefix: "atomcode",
    title: "AtomCode",
    short: "AT",
    description:
      "AtomCode 平行渠道：浏览器 OAuth 授权或手动导入凭据，支持账号管理、额度与套餐查询、签到（领取 CodingPlan）与模型目录刷新；对话走 AtomGit LLM 网关，请求带 atomcode-signing-v1 签名头，统一以 atomcode/ 前缀暴露。",
    login: "oauth",
    loginHint:
      "点击「开始授权」后会拉起独立临时 profile 的浏览器窗口打开 AtomGit 授权页（不复用日常浏览器会话，可连续登录多个不同账号），完成登录并确认授权后窗口会自动关闭并添加账号；也可在「手动导入」里粘贴含 accessToken / refreshToken / uid 的凭据 JSON。",
    manualHint: '{"accessToken":"...","refreshToken":"...","uid":"...","email":"可选","name":"可选备注"}',
    checkin: true,
    checkinState: "checkin",
    balance: "balance",
    balanceLabel: "额度",
    idLabel: "AtomCode UID",
    settings: ["rotate", "autoCheckin", "checkinHour", "keepaliveEnabled", "keepaliveRefreshSec"],
    railSub: "AtomCode · OAuth 登录",
    accountHint:
      "支持浏览器 OAuth 授权登录与手动导入凭据 JSON（必须含 uid，用于请求签名）；凭据加密落盘，令牌到期前自动续期，上游返回 400/401/403 判定会话失效并进入 15 分钟冷却。可添加多个账号并指定当前或开启轮换。签到即领取 CodingPlan 套餐：套餐仍有效时直接记为跳过，不打扰上游接口。",
    modelHint:
      "模型目录按当前账号套餐档位从 CodingPlan models-v2 实时拉取，模型名清洗为安全 key 后暴露为 atomcode/<key>，对话时还原真实模型 id 并签名转发；每天首次对话会校验一次模型名，不在目录中直接返回 400。",
    settingsHint:
      "保存后立即生效。未开启轮换时固定使用当前账号；指定账号（设为当前）会自动停止轮换。每日自动签到按北京时间到点后检查套餐，仅在套餐缺失、剩余 0 天或过期超 1 天宽限期时按 Max→Pro→Lite 顺序领取一次。保活默认关闭，开启后按间隔刷新令牌与额度，避免长期不对话导致令牌失效。",
  },
  meoo: {
    slug: "meoo",
    prefix: "meoo",
    title: "Meoo",
    short: "ME",
    description:
      "Meoo 平行渠道：设备码授权登录或手动导入 Cookie / 个人 AK（meoo_ak_），自动开通项目与云服务并换取项目 AK；支持积分查询、每日登录积分签到、模型目录刷新（内置 + 上游并集）与多账号轮换，统一以 meoo/ 前缀暴露。",
    login: "device",
    cookieLogin: true,
    loginHint:
      "网页登录（自动抓取 Cookie）：在浏览器窗口打开 meoo.com 完成登录，服务端自动抓取网页登录态 Cookie 并立即领取每日登录积分（如 500 积分）。也可用「发起设备码登录」完成设备授权，或在「手动导入」里粘贴 Cookie 或个人 AK（meoo_ak_ 开头）。",
    manualHint: '{"cookie":"…"} 或 {"personalAK":"meoo_ak_…"}，也可直接粘贴纯文本 Cookie / 个人 AK（每行一个）',
    checkin: true,
    checkinState: "checkin",
    balance: "balance",
    balanceLabel: "积分",
    idLabel: "Meoo 用户 ID",
    settings: [
      "rotate",
      "autoCheckin",
      "checkinHour",
      "keepaliveEnabled",
      "keepaliveRefreshSec",
      "requestTimeoutSeconds",
    ],
    railSub: "Meoo · 网页登录自动抓 Cookie / 设备码登录",
    accountHint:
      "支持浏览器网页登录自动抓取 Cookie（登录即到账每日积分，如 500 积分）、设备码授权登录与手动导入 Cookie / 个人 AK；账号操作栏可「补充 Cookie / 更新 Cookie」，仅更新登录态不新建账号。每日登录积分（签到）只认网页 Cookie，设备码登录的账号需补充 Cookie 后才能签到。",
    modelHint:
      "模型目录为内置模型与上游 /models（项目 AK）的并集，默认别名（deepseek/qwen/glm 等写法）同时作为可请求入口暴露，统一以 meoo/<model> 前缀输出；5 分钟缓存，刷新失败保留上次成功目录。",
    settingsHint:
      "保存后立即生效。未开启轮换时固定使用当前账号；指定账号（设为当前）会自动停止轮换。每日自动签到按北京时间到点后调用每日登录奖励接口，已到账记为跳过，每账号每天最多累计一次。保活默认关闭，开启后按间隔刷新身份与积分。请求超时按秒计，默认 180 秒。",
  },
  capy: {
    slug: "capy",
    prefix: "capy",
    title: "Capy",
    short: "CY",
    description:
      "Capy 平行渠道：按 Capy 桌面端协议接入（Clerk 桌面登录 + 设备隧道 + realtime 早期流式 + 原生工具调用），浏览器弹窗登录 capy.ai 自动抓取 Clerk Cookie（也支持邮箱密码 / 邮箱验证码 / 粘贴 Clerk 凭据），可选 HTTP(S)/SOCKS5(5H) 渠道代理（请求、隧道、realtime、浏览器登录全走代理）；只转发 Capy 免费模型（/app/models 零价 + routing -ads 双源判定），tools 支持提示词级 envelope 与原生 tool_use 两种桥接，同时提供 OpenAI /v1/chat/completions 与 Anthropic /v1/messages 兼容接口，统一以 capy/ 前缀暴露。",
    login: "credentials",
    cookieLogin: true,
    proxy: true,
    loginHint:
      "推荐点「网页登录」：服务端拉起独立浏览器窗口打开 capy.ai 登录页（邮箱密码 / 邮箱验证码 / Google 等均可），登录成功后自动抓取 Clerk Cookie、换取会话、签发 API Key、绑定并上线设备。也可在下方用注册邮箱 + 密码直接登录（Clerk 两步登录），或在「手动导入」粘贴 clientJwt / sessionId（或 capy2api -dump 输出的 JSON）。",
    manualHint:
      '{"clientJwt":"eyJ...","sessionId":"sess_...","orgId":"org_...","deviceId":"可选","deviceToken":"可选","apiKey":"可选"}；也支持 capy2api -dump：{"uid":"user_...","session_id":"sess_...","client_jwt":"eyJ...","org_ids":["org_..."]}',
    checkin: false,
    checkinState: "",
    balance: "balance",
    balanceLabel: "余额",
    idLabel: "Capy 账号",
    settings: [
      "rotate",
      "keepaliveEnabled",
      "keepaliveRefreshSec",
      "requestTimeoutSeconds",
      "capyToolsMode",
      "capyRealtimeEnabled",
      "capyAllowBash",
      "capyBashTimeoutSeconds",
      "capyTurnBehavior",
      "capyStall",
      "capyCompact",
      "capyPrewarm",
      "capySession",
    ],
    railSub: "Capy · 浏览器登录",
    accountHint:
      "推荐用「网页登录」拉起独立 browser 窗口登录 capy.ai 并自动抓取 Clerk Cookie（弹窗保持打开可连续登录多个账号；也可对已有账号点「更新 Cookie」）；也支持邮箱密码 / 邮箱验证码与手动导入 Clerk 凭据（clientJwt + sessionId；仅 capy_ API Key 无法建线程）。登录后自动绑定一台由本服务托管的在线设备（设备隧道），对话时线程绑定该设备；多账号可指定当前或开启轮换。Capy 没有每日签到活动。",
    modelHint:
      "只转发免费模型：/app/models 里 pricing 为 0/0 的 Capy 免费模型 + /app/orgs/{org}/models/routing 里 ticked 的 -ads 广告支持免费模型的并集（按账号/地区动态发现），统一暴露为 capy/<模型 ID>；模型目录为空时对话会被 fail-closed 拒绝，请先点「刷新模型」。",
    settingsHint:
      "保存后立即生效。未开启轮换时固定使用当前账号；指定账号（设为当前）会自动停止轮换。保活默认开启：按间隔预热 Clerk 会话并刷新余额/模型目录，同时维持设备隧道在线。请求超时按秒计，默认 60 秒。工具桥接默认 envelope（提示词级 JSON envelope，模型稳定）；native 模式优先用原生 tool_use（realtime / 轮询捕获后映射到客户端工具），请求体也可传 tools_mode 逐请求覆盖。realtime 早期流式默认开启（失败自动回退公开 SSE / 轮询）。本地 bash 默认关闭：开启后 Capy agent 可通过设备隧道在本服务本机执行 bash（工作目录限制在 worktrees 内，输出截断 1 MiB，超时秒数可配），请仅在可信环境开启。续轮发送通道 send_via 默认 app（业务 API）；public 使用公开 API 发送消息（自动模式下被 401/403/404/405/429 拒绝时回退 app）。system 变化策略默认 rebuild（重建 jam）；append 把新 system 追加到旧 jam；ignore 忽略变化。首 token/失速超时默认 45 秒，连续轮询无新事件上限默认 24 次。compact 观察阈值默认 300000 token 仅告警，rotate 阈值默认 0（关闭）即超阈值自动新开 jam。预热 jam 默认 0（关闭）。terminalOnlyModels 默认 deepseek/（仅流式下发终态 message_user，跳过 provisional text-delta）。可在下方「代理」卡片启用 HTTP(S)/SOCKS5(5H) 渠道代理（同 KroWork 国际版）：启用后 Clerk 登录、业务 API、公开 SSE、设备隧道、realtime 与浏览器登录窗口全部走该代理，保存后会重建隧道使新出口立即生效。",
  },
  freecode: {
    slug: "freecode",
    prefix: "freecode",
    title: "Freecode",
    short: "FC",
    description:
      "Freecode（freecode.sh）平行渠道：网页登录自动抓取会话 Cookie（也支持粘贴 Cookie / cURL / Cookie-Editor JSON / 裸令牌），可选 HTTP(S)/SOCKS5(5H) 渠道代理；对话走 freecode.sh 云项目 + 事件流（REST 提交 + WebSocket 只收事件），工具调用通过 <<<RELAY>>> 纯文本中继桥接，超长上下文自动分片，统一以 freecode/ 前缀暴露。",
    login: "browser",
    cookieLogin: true,
    proxy: true,
    loginHint:
      "推荐点「网页登录」：服务端拉起独立临时配置的浏览器窗口打开 freecode.sh，完成登录后会自动抓取 __Secure-freecode.session_token Cookie 并保存账号（弹窗保持打开可连续登录多个账号）。也可在「手动导入」粘贴 Cookie、cURL（bash / cmd）、Cookie-Editor 导出的 JSON 或裸会话令牌。",
    manualHint: '{"cookie":"__Secure-freecode.session_token=…"} 或纯文本 Cookie / cURL / 裸令牌（每行一个）',
    checkin: false,
    checkinState: "",
    balance: "usage",
    balanceLabel: "日额度",
    idLabel: "Freecode 账号",
    settings: [
      "rotate",
      "keepaliveEnabled",
      "keepaliveRefreshSec",
      "requestTimeoutSeconds",
      "generationTimeoutSeconds",
      "longPromptMode",
      "maxPromptChars",
      "maxPromptChunks",
      "pluginsMode",
      "useScratchProject",
      "resetChatPerRequest",
      "autoCleanStoragePercent",
      "maxAccountRetries",
      "queueWaitSeconds",
      "serializePerAccount",
      "modelAliases",
    ],
    railSub: "Freecode · 网页登录 / Cookie",
    accountHint:
      "推荐用「网页登录」自动抓取会话 Cookie（弹窗保持打开可连续登录多个账号；也可对已有账号点「更新 Cookie」），或在「手动导入」粘贴 Cookie / cURL / Cookie-Editor JSON / 裸令牌。账号池可指定当前账号或开启轮换；刷新会读取今日用量比例、云项目时长、存储占用与会话到期时间，登录态失效会明确标记并冷却。Freecode 没有每日签到活动。",
    modelHint:
      "模型目录来自 freecode.sh /api/workspace/funded-models（含 free / gemini-neon / muse-ember / freecode-desktop 等，10 分钟缓存），统一暴露为 freecode/<model>；可在设置里配置「模型别名」把任意模型名（如 gpt-6.1-sol）映射到上游模型，`*` 作为未知模型兜底。每日首次对话会校验模型名并给出近似建议。",
    settingsHint:
      "保存后立即生效，逻辑与 freecode2api 对齐：同时支持 /v1/chat/completions 与 /v1/responses。未开启轮换时固定使用当前账号；指定账号（设为当前）会自动停止轮换。长文本模式：chunk=超过 16,000 字符自动按段落分片投喂（默认），truncate=保留头 55% + 尾 45% 截断，reject=直接返回 400。插件默认关闭（empty）；开启 default 会请求云端 chrome/debugging/react 插件。默认使用 scratch 项目且每请求新建子对话，避免上下文串话与忙碌冲突；关闭后复用暖项目与暖对话。模型别名每行一条「别名=上游模型」，内置 deepseek/deepseek-4.1-flash → free、muse → muse-ember，`*=free` 作为未知模型兜底。可在下方「代理」卡片启用 HTTP(S)/SOCKS5(5H) 渠道代理：启用后 REST、事件流与浏览器登录窗口全部走该代理；上游返回 vpn_blocked 时请配置住宅代理。保活默认开启（默认 6 小时）：按间隔校验登录态并吸收续期 Cookie、刷新额度与模型目录，存储占用超过阈值时自动清理 API 自有云项目。",
  },
}

export const PARALLEL_CHANNEL_ORDER = [
  "kroworkcn",
  "krowork",
  "kbot",
  "quwork2",
  "teleagent",
  "catpaw",
  "scnet",
  "phanthy",
  "inkstone",
  "codar",
  "atomcode",
  "meoo",
  "capy",
  "freecode",
] as const
