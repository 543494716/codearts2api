import { defaultSettings, type AppConfig } from "./config.ts"
import { setLogLevel } from "./logger.ts"
import { loadOrCreateSecretKey } from "./crypto/secretbox.ts"
import { StateStore } from "./store/state.ts"
import { BenefitStore, LogStore } from "./store/logs.ts"
import { AstronClient } from "./astron/client.ts"
import { AccountService } from "./astron/accounts.ts"
import { createWechatQrLogin, type WechatQrLogin } from "./astron/qr-login.ts"
import { CatalogService } from "./astron/catalog.ts"
import { AccountSelector } from "./gateway/select.ts"
import { GatewayEngine } from "./gateway/engine.ts"
import { UsageService } from "./gateway/usage.ts"
import { ChatGateway } from "./gateway/chat.ts"
import { AuthService } from "./auth.ts"
import { Scheduler } from "./scheduler.ts"
import type { AstronApi } from "./astron/types.ts"

export interface Services {
  config: AppConfig
  startedAt: number
  masterKey: Buffer
  store: StateStore
  logs: LogStore
  benefits: BenefitStore
  client: AstronApi
  accounts: AccountService
  qrLogin: WechatQrLogin
  catalog: CatalogService
  selector: AccountSelector
  engine: GatewayEngine
  usage: UsageService
  chat: ChatGateway
  auth: AuthService
  scheduler: Scheduler
  generatedPassword?: string
}

export interface CreateServicesOptions {
  client?: AstronApi
  qrLogin?: WechatQrLogin
}

/** Wire the runtime object graph. Tests may inject a fake upstream client. */
export async function createServices(config: AppConfig, options: CreateServicesOptions = {}): Promise<Services> {
  setLogLevel(config.logLevel)
  const masterKey = loadOrCreateSecretKey(config.dataDir, config.secretKey)
  const store = new StateStore(config.dataDir, defaultSettings(config))
  const loaded = await store.load()
  let generatedPassword = loaded.generatedPassword
  if (config.adminPassword !== undefined && config.adminPassword !== "" && store.passwordGenerated()) {
    await store.setPassword(config.adminPassword)
    generatedPassword = undefined
  }

  const settings = store.settings
  const logs = new LogStore(config.dataDir, settings.logMaxEntries, settings.logRetentionDays)
  await logs.init()
  const benefits = new BenefitStore(config.dataDir)
  await benefits.init()

  const client =
    options.client ??
    new AstronClient({
      upstreamBase: settings.upstreamBase,
      modelsBase: settings.modelsBase,
      workspaceBase: settings.workspaceBase,
      studioVersion: settings.studioVersion,
      clientType: settings.clientType,
      version: "0.1.0",
    })
  const accounts = new AccountService(store, client, masterKey, benefits)
  const qrLogin = options.qrLogin ?? createWechatQrLogin()
  const catalog = new CatalogService(store, client, accounts, config.dataDir)
  await catalog.load()

  const selector = new AccountSelector(store, accounts, catalog)
  const engine = new GatewayEngine({ store, client, accounts, catalog, selector })
  const usage = new UsageService(store, logs)
  const chat = new ChatGateway(engine, catalog, usage)
  const auth = new AuthService(store, masterKey)

  const services: Services = {
    config,
    startedAt: Date.now(),
    masterKey,
    store,
    logs,
    benefits,
    client,
    accounts,
    qrLogin,
    catalog,
    selector,
    engine,
    usage,
    chat,
    auth,
    scheduler: undefined as unknown as Scheduler,
    ...(generatedPassword === undefined ? {} : { generatedPassword }),
  }
  services.scheduler = new Scheduler(services)
  return services
}
