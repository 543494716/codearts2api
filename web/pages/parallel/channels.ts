/** 新增 4 个平行渠道的前端描述。 */
export interface ParallelChannelUi {
  slug: string
  prefix: string
  title: string
  short: string
  description: string
  /** 登录方式：oauth=浏览器授权；device=设备码；browser=本机浏览器抓令牌；local=从本机夸克导入 */
  login: "oauth" | "device" | "browser" | "local" | "none"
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
  /** 需要在界面展示的设置项 */
  settings?: (
    | "rotate"
    | "autoCheckin"
    | "checkinHour"
    | "strategy"
    | "userDataDir"
    | "autoRefreshMinutes"
    | "requestTimeoutSeconds"
  )[]
  /** 侧栏副标题 */
  railSub: string
  /** 账号页提示文案 */
  accountHint: string
  /** 模型页提示文案 */
  modelHint: string
  /** 设置页提示文案 */
  settingsHint?: string
  /** 设置页是否展示代理配置卡片（目前仅 KroWork 国际版）。 */
  proxy?: boolean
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
    loginHint: "点击「开始授权」后在打开的 KroWork 页面完成登录（回调 http://127.0.0.1:17321/callback），登录完成后弹窗会自动关闭。",
    manualHint: '{"idToken":"eyJ...","refreshToken":"...","userId":"...","deviceId":"..."}',
    checkin: true,
    checkinState: "checkin",
    balance: "balance",
    balanceLabel: "积分",
    idLabel: "用户 ID",
    settings: ["rotate", "autoCheckin", "checkinHour"],
    railSub: "KroWork 国内版 · OAuth 登录",
    accountHint: "支持浏览器 OAuth 授权登录，也可手动导入 ID Token；重复登录可添加多个账号（同一用户会更新凭据）。凭据到期会尝试用 refresh_token 自动续期。",
    modelHint: "模型目录来自 KroWork /config/model-map；不同模型按 provider_type 走 chat / responses / messages 上游协议。",
    settingsHint: "保存后立即生效。未开启轮换时固定使用当前账号；指定账号（设为当前）会自动停止轮换。每日自动签到按北京时间到点后执行，每账号每天最多领取一次。",
  },
  krowork: {
    slug: "krowork",
    prefix: "KroWork",
    title: "KroWork 国际版",
    short: "KG",
    description:
      "KroWork 国际版平行渠道：模型以 KroWork/ 前缀暴露，账号与积分独立于国内版，不经过上游网关。",
    login: "oauth",
    loginHint: "点击「开始授权」后在打开的 KroWork 国际版页面完成登录（回调 http://127.0.0.1:17321/callback），登录完成后弹窗会自动关闭。",
    manualHint: '{"idToken":"eyJ...","refreshToken":"...","userId":"...","deviceId":"..."}',
    checkin: false,
    checkinState: "",
    balance: "balance",
    balanceLabel: "积分",
    idLabel: "用户 ID",
    settings: ["rotate"],
    proxy: true,
    railSub: "KroWork 国际版 · OAuth 登录",
    accountHint: "支持浏览器 OAuth 授权登录，也可手动导入 ID Token；重复登录可添加多个账号（同一用户会更新凭据）。凭据到期会尝试用 refresh_token 自动续期。",
    modelHint: "模型目录来自 KroWork 国际版 /config/model-map；不同模型按 provider_type 走 chat / responses / messages 上游协议。",
    settingsHint: "保存后立即生效。未开启轮换时固定使用当前账号；指定账号（设为当前）会自动停止轮换。国际版账号与积分独立于国内版。",
  },
  kbot: {
    slug: "kbot",
    prefix: "KBot",
    title: "夸克 KBot",
    short: "KB",
    description:
      "夸克 KBot 平行渠道：模型以 KBot/ 前缀暴露，凭据可从本机夸克浏览器读取（含内核 CDP 采集），也支持手动导入。",
    login: "local",
    loginHint: "点击「从本机夸克导入」读取本机夸克浏览器的 KBot 登录凭据；缺少签名材料时会自动启动夸克内核采集（需要已安装夸克）。也可在手动导入里粘贴另一个账号的凭据。",
    manualHint: '{"nickname":"...","userId":"...","utdId":"...","kpsWg":"...","signWg":"...","vcode":"..."}',
    checkin: false,
    checkinState: "",
    balance: "usage",
    balanceLabel: "额度",
    idLabel: "KBot UID",
    settings: ["userDataDir", "autoRefreshMinutes", "requestTimeoutSeconds"],
    railSub: "夸克 KBot · 本机导入",
    accountHint: "凭据来自本机夸克浏览器数据目录，或手动粘贴凭据 JSON；可导入多个账号并在账号池里点击「设为当前」切换。请求会带夸克签名头。上游没有签到接口，只支持额度查询与自动刷新。",
    modelHint: "模型目录来自夸克 KBot /harness/models，自动过滤非对话模型与 browser-agent 模型。",
    settingsHint: "夸克 KBot 上游不提供签到接口，这里配置本机凭据目录、额度/模型自动刷新间隔与请求超时。保存后立即生效。",
  },
  quwork2: {
    slug: "quwork2",
    prefix: "QuWork2",
    title: "QuWork",
    short: "QW",
    description:
      "QuWork 平行渠道：模型以 QuWork2/ 前缀暴露，支持网页登录抓取令牌、多账号轮换、积分查询与每日签到。",
    login: "browser",
    loginHint: "点击「网页登录」后会拉起独立浏览器窗口并打开 QuWork 登录页，完成登录后保持窗口打开等待服务自动抓取令牌。",
    manualHint: '{"llmToken":"...","accessToken":"可选","userId":"可选","name":"账号名"}',
    checkin: true,
    checkinState: "reward",
    balance: "credits",
    balanceLabel: "积分",
    idLabel: "用户 ID",
    settings: ["rotate", "autoCheckin", "checkinHour", "strategy"],
    railSub: "QuWork · 网页登录",
    accountHint: "支持网页登录自动抓取令牌，也可手动导入模型令牌（llmToken）与可选 accessToken（查询积分/签到需要）；可重复登录添加多个账号（同一用户会更新凭据）。账号池里可指定当前账号或开启多账号轮换。",
    modelHint: "模型目录来自 QuWork /v1/models，自动过滤非对话模型；对话请求直通 /chat/completions。",
    settingsHint: "保存后立即生效。指定账号后固定使用该账号并停止轮换；仅网页登录账号（含 accessToken）支持积分与签到；每日自动签到按北京时间到点后核对，每账号每天最多尝试一次。",
  },
}

export const PARALLEL_CHANNEL_ORDER = ["kroworkcn", "krowork", "kbot", "quwork2"] as const
