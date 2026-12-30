import { lazy } from "react"
import { Navigate } from "react-router-dom"
import type { RouteObject } from "react-router-dom"

import OverviewPage from "./pages/overview/index"

const CallersPage = lazy(() => import("./pages/callers/index"))
const ChannelsPage = lazy(() => import("./pages/channels/index"))
const Astudio2Page = lazy(() => import("./pages/astudio2/index"))
const LingxiPage = lazy(() => import("./pages/lingxi/index"))
const KukuPage = lazy(() => import("./pages/kuku/index"))
const DumatePage = lazy(() => import("./pages/dumate/index"))
const KroworkCnPage = lazy(() => import("./pages/kroworkcn/index"))
const KroworkPage = lazy(() => import("./pages/krowork/index"))
const KbotPage = lazy(() => import("./pages/kbot/index"))
const Quwork2Page = lazy(() => import("./pages/quwork2/index"))
const InkstonePage = lazy(() => import("./pages/inkstone/index"))
const CodarPage = lazy(() => import("./pages/codar/index"))
const AtomCodePage = lazy(() => import("./pages/atomcode/index"))
const MeooPage = lazy(() => import("./pages/meoo/index"))
const CapyPage = lazy(() => import("./pages/capy/index"))
const FreecodePage = lazy(() => import("./pages/freecode/index"))
const ScnetPage = lazy(() => import("./pages/scnet/index"))
const PluginsPage = lazy(() => import("./pages/plugins/index"))

export const routes: RouteObject[] = [
  { path: "/", element: <Navigate to="/overview" replace /> },
  { path: "/overview", element: <OverviewPage /> },
  { path: "/channels", element: <ChannelsPage /> },
  { path: "/callers", element: <CallersPage /> },
  { path: "/astudio2", element: <Astudio2Page /> },
  { path: "/lingxi", element: <LingxiPage /> },
  { path: "/kuku", element: <KukuPage /> },
  { path: "/dumate", element: <DumatePage /> },
  { path: "/kroworkcn", element: <KroworkCnPage /> },
  { path: "/krowork", element: <KroworkPage /> },
  { path: "/kbot", element: <KbotPage /> },
  { path: "/quwork2", element: <Quwork2Page /> },
  { path: "/inkstone", element: <InkstonePage /> },
  { path: "/codar", element: <CodarPage /> },
  { path: "/atomcode", element: <AtomCodePage /> },
  { path: "/meoo", element: <MeooPage /> },
  { path: "/capy", element: <CapyPage /> },
  { path: "/freecode", element: <FreecodePage /> },
  { path: "/plugins", element: <PluginsPage /> },
  { path: "/settings", element: <Navigate to="/channels?openSettings=network" replace /> },
  { path: "*", element: <Navigate to="/overview" replace /> },
]
