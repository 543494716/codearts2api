/** 灵犀平行渠道顶层导航页（渠道管理里的分组由 LingxiRailGroup 注入）。 */
import LingxiPanel from "./LingxiPanel"

export default function LingxiPage() {
  return (
    <section className="c2a-view" id="c2a-view-lingxi" data-view="lingxi">
      <div className="c2a-page">
        <LingxiPanel />
      </div>
    </section>
  )
}
