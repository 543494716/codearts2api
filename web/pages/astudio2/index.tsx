/** astudio2 顶层导航页（渠道管理里的 astudio2 分组由 Astudio2RailGroup 注入）。 */
import Astudio2Panel from "./Astudio2Panel"

export default function Astudio2Page() {
  return (
    <section className="c2a-view" id="c2a-view-astudio2" data-view="astudio2">
      <div className="c2a-page">
        <Astudio2Panel />
      </div>
    </section>
  )
}
