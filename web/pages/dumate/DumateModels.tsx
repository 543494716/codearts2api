/** 模型目录（静态快照）：逐个开关控制是否出现在 `/v1/models`。 */
import type { DumateModel } from "../../api/dumate"
import styles from "./index.module.less"

interface Props {
  models: DumateModel[]
  busy: string
  onToggle: (slug: string, hidden: boolean) => Promise<void>
}

function fmtTokens(value: number): string {
  return value >= 1000 ? `${Math.round(value / 1024)}K` : String(value)
}

export function DumateModels({ models, busy, onToggle }: Props) {
  return (
    <section className={styles.tableCard}>
      <div className={styles.tableHead}>
        <h2 className={styles.cardTitle}>模型列表</h2>
        <span className={styles.badge}>静态目录 · 上游不提供拉取接口</span>
      </div>

      {models.length === 0 ? (
        <div className={styles.empty}>目录为空。</div>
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
            {models.map((model) => (
              <tr key={model.slug}>
                <td>
                  <span className={styles.mono}>{model.slug}</span>
                  <div className={styles.hint}>{model.name}</div>
                </td>
                <td className={styles.mono}>{fmtTokens(model.contextWindow)}</td>
                <td className={styles.mono}>{fmtTokens(model.maxOutputTokens)}</td>
                <td>
                  <span className={styles.badge}>文本</span>{" "}
                  {model.supportsToolCall && <span className={styles.badge}>工具（best-effort）</span>}
                </td>
                <td>
                  <label className={styles.switchRow}>
                    <input
                      type="checkbox"
                      checked={model.available}
                      disabled={busy === `model:${model.slug}`}
                      onChange={(event) => void onToggle(model.slug, !event.target.checked)}
                    />
                    {model.available ? "下发" : "已隐藏"}
                  </label>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <p className={styles.hint}>
        上游是网页端套壳，没有原生 tools 参数：工具调用由本服务把工具定义渲染进 prompt 再解析回来，
        自定义工具可能被模型拒绝。上下文与最大输出是按网页端能力给的估计值，上游并不返回。
      </p>
    </section>
  )
}
