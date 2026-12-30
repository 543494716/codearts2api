/** 模型页：接入信息 + 目录卡片 + 模型表格（与 lingxi / dumate 保持一致）。 */
import type { ParallelEndpoint, ParallelModel } from "../../api/parallel"
import type { ParallelChannelUi } from "./channels"
import styles from "./ParallelPanel.module.less"

interface Props {
  channel: ParallelChannelUi
  models: ParallelModel[]
  endpoint: ParallelEndpoint | null
  busy: string
  onRefresh: () => void
  onToggle: (slug: string, hidden: boolean) => void
  onCopy: (text: string) => void
}

function fmtTokens(value: unknown): string {
  const num = Number(value ?? 0)
  if (!Number.isFinite(num) || num <= 0) return "—"
  return num >= 1000 ? `${Math.round(num / 1024)}K` : String(num)
}

function capabilityBadges(model: ParallelModel): string[] {
  const badges = ["文本"]
  if (model.toolCall === true) badges.push("工具")
  if (model.images === true) badges.push("图片")
  if (model.reasoning === true) badges.push("推理")
  return badges
}

/** 不可下发模型（已隐藏）的锁定图标。 */
function LockIcon() {
  return (
    <svg className={styles.lockIcon} viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false">
      <path
        fill="currentColor"
        d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2h.75c.69 0 1.25.56 1.25 1.25v4.5c0 .69-.56 1.25-1.25 1.25h-6.5C4.06 14 3.5 13.44 3.5 12.75v-4.5C3.5 7.56 4.06 7 4.75 7h.75Zm1.25 0h2.5V5a1.25 1.25 0 0 0-2.5 0v2Z"
      />
    </svg>
  )
}

export function ParallelModels({ channel, models, endpoint, busy, onRefresh, onToggle, onCopy }: Props) {
  const available = models.filter((model) => model.available).length
  const hidden = models.length - available

  return (
    <>
      <div className={styles.grid}>
        <section className={styles.card}>
          <h2 className={styles.cardTitle}>接入信息</h2>
          <div className={styles.copyRow}>
            <div className={styles.copyText}>
              <span className={styles.copyLabel}>Base URL</span>
              <code className={styles.mono}>{endpoint?.baseUrl ?? "/v1"}</code>
            </div>
            <button type="button" className="c2a-btn c2a-btn--ghost" onClick={() => onCopy(endpoint?.baseUrl ?? "/v1")}>
              复制
            </button>
          </div>
          {(endpoint?.baseUrls ?? []).map((url) => (
            <div className={styles.copyRow} key={url}>
              <div className={styles.copyText}>
                <span className={styles.copyLabel}>局域网 Base URL</span>
                <code className={styles.mono}>{url}</code>
              </div>
              <button type="button" className="c2a-btn c2a-btn--ghost" onClick={() => onCopy(url)}>
                复制
              </button>
            </div>
          ))}
          <div className={styles.copyRow}>
            <div className={styles.copyText}>
              <span className={styles.copyLabel}>API Key</span>
              <code className={styles.mono}>
                {endpoint?.apiKey === undefined || endpoint.apiKey === "" ? "（与网关同一把）" : endpoint.apiKey}
              </code>
            </div>
            <button
              type="button"
              className="c2a-btn c2a-btn--ghost"
              disabled={endpoint?.apiKey === undefined || endpoint.apiKey === ""}
              onClick={() => onCopy(endpoint?.apiKey ?? "")}
            >
              复制
            </button>
          </div>
          <div className={styles.copyRow}>
            <div className={styles.copyText}>
              <span className={styles.copyLabel}>模型</span>
              <code className={styles.mono}>
                {channel.prefix}/&lt;模型名&gt;，例如 {channel.prefix}/&lt;模型 ID&gt;
              </code>
            </div>
          </div>
          <p className={styles.hint}>
            走 <code>/v1/chat/completions</code>、<code>/v1/messages</code>（Anthropic 兼容）、
            <code>/v1/responses</code>（OpenAI Responses，渠道支持时）与 <code>/v1/models</code>；API Key
            与主网关共用同一把。
          </p>
        </section>

        <section className={styles.card}>
          <h2 className={styles.cardTitle}>目录</h2>
          <div className={styles.statRow}>
            <span>模型总数</span>
            <strong>{models.length}</strong>
          </div>
          <div className={styles.statRow}>
            <span>可下发（/v1/models 可见）</span>
            <strong>{available}</strong>
          </div>
          <div className={styles.statRow}>
            <span>已隐藏</span>
            <strong>{hidden}</strong>
          </div>
          <div className={styles.toolbar} style={{ marginTop: 12, marginBottom: 0 }}>
            <button type="button" className="c2a-btn" disabled={busy === "refresh-models"} onClick={onRefresh}>
              {busy === "refresh-models" ? "刷新中…" : "刷新模型目录"}
            </button>
          </div>
          <p className={styles.hint}>{channel.modelHint}</p>
        </section>
      </div>

      <section className={styles.tableCard}>
        <div className={styles.tableHead}>
          <h2 className={styles.cardTitle}>模型列表</h2>
          <span className={styles.badge}>来自上游目录</span>
        </div>

        {models.length === 0 ? (
          <div className={styles.empty}>
            {channel.bridge
              ? "目录为空。请确认 Agent2API 已启动并启用 teleagent-agent2api 插件后点击「刷新模型目录」。"
              : "目录为空。请先登录账号或点击「刷新模型目录」。"}
          </div>
        ) : (
          <table className={styles.table}>
            <thead>
              <tr>
                <th>模型</th>
                <th>上下文</th>
                <th>最大输出</th>
                <th>能力</th>
                <th>下发</th>
              </tr>
            </thead>
            <tbody>
              {models.map((model) => {
                const locked = !model.available
                const probeFailed = model.probeFailed === true
                const probeError = typeof model.probeError === "string" ? model.probeError : ""
                const lockTitle = probeFailed
                  ? `探针失败（对话不可用）${probeError !== "" ? `：${probeError}` : ""}`
                  : "不可下发（已隐藏，不在 /v1/models 中）"
                const lockLabel = probeFailed ? `探针失败：${probeError || "对话不可用"}` : "不可下发"
                return (
                  <tr key={model.id} className={locked ? styles.rowLocked : undefined}>
                    <td>
                      <span className={styles.modelName}>
                        {locked ? (
                          <span className={styles.lockWrap} title={lockTitle} aria-label={lockLabel}>
                            <LockIcon />
                          </span>
                        ) : null}
                        <span className={styles.mono}>{model.id}</span>
                      </span>
                      <div className={styles.hint}>
                        {model.name}
                        {probeFailed && probeError !== "" ? ` · ${probeError}` : ""}
                      </div>
                    </td>
                    <td className={styles.mono}>{fmtTokens(model.contextWindow)}</td>
                    <td className={styles.mono}>{fmtTokens(model.maxTokens)}</td>
                    <td>
                      {capabilityBadges(model).map((badge) => (
                        <span key={badge} className={styles.badge}>
                          {badge}
                        </span>
                      ))}
                    </td>
                    <td>
                      <label className={styles.switchRow}>
                        <input
                          type="checkbox"
                          checked={model.available}
                          disabled={busy === `model:${model.slug}`}
                          onChange={(event) => onToggle(model.slug, !event.target.checked)}
                        />
                        {model.available ? "下发" : probeFailed ? "探针失败（不可下发）" : "已隐藏（不可下发）"}
                      </label>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
        <p className={styles.hint}>{channel.modelHint}</p>
      </section>
    </>
  )
}
