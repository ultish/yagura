import { Menu, Search as SearchIcon } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ProjectNames } from "./lib/project-names";
import { LiveContext, useAnyOffline, useApi, useLiveVersion, useNeedsToken, usePath, type BellItem } from "./api";
import { Agent, AgentByNo, UnitAgent } from "./pages/Agent";
import { Prompts } from "./pages/Prompts";
import { Unit } from "./pages/Unit";

// The repo browser carries Monaco, so it loads only when opened.
const Repo = lazy(() => import("./pages/Repo"));
const Spec = lazy(() => import("./pages/Spec"));
import { Agents } from "./pages/Agents";
import { Home } from "./pages/Home";
import { Project } from "./pages/Project";
import { Graph } from "./pages/Graph";
import { NewProject } from "./pages/NewProject";
import { Projects } from "./pages/Projects";
import { Environments } from "./pages/Environments";
import { Environment } from "./pages/Environment";
import { DoctorRun } from "./pages/DoctorRun";
import { Gates } from "./pages/Gates";
import { Repos } from "./pages/Repos";
import { Settings } from "./pages/Settings";
import { Search } from "./pages/Search";
import { Talk } from "./pages/Talk";
import markDark from "./assets/mark-dark.png";
import markLight from "./assets/mark-light.png";
import { Link } from "./ui/Link";
import { TokenGate } from "./ui/TokenGate";
import { usePinnedHeight } from "./ui/PageHead";
import { BellAlert } from "./ui/BellAlert";
import { SearchBox } from "./ui/SearchBox";
import { Slideout } from "./ui/Slideout";
import { MOBILE, useMediaQuery } from "./lib/media";
import type { CostSummary } from "@yagura/core";
import { usd } from "./lib/format";
import { markTourSeen, startTour, tourSeen } from "./lib/tour";

type Theme = "night" | "day";

function useTheme(): [Theme, () => void] {
  const [theme, setTheme] = useState<Theme>(() => (document.documentElement.dataset.theme === "day" ? "day" : "night"));
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem("yagura.theme", theme);
    } catch {}
  }, [theme]);
  return [theme, () => setTheme((t) => (t === "night" ? "day" : "night"))];
}

const NAV = [
  { to: "/", label: "The watch", match: (p: string) => p === "/" },
  { to: "/talk", label: "Talk", match: (p: string) => p.startsWith("/talk") },
  { to: "/projects", label: "Projects", match: (p: string) => p === "/projects" || p.startsWith("/p/") },
  { to: "/agents", label: "Agents", match: (p: string) => p.startsWith("/agents") || p.startsWith("/a/") },
  { to: "/gates", label: "Gates", match: (p: string) => p === "/gates" },
  { to: "/repos", label: "Repos", match: (p: string) => p === "/repos" || p.startsWith("/r/") },
  { to: "/environments", label: "Environments", match: (p: string) => p === "/environments" || p.startsWith("/e/") || p.startsWith("/d/") },
  { to: "/settings", label: "Settings", match: (p: string) => p === "/settings" || p === "/prompts" },
];

function CostPill() {
  const { data } = useApi<CostSummary>("/api/cost", { poll: 30_000 });
  if (!data) return null;
  return (
    <Link
      to="/agents"
      className="mono"
      aria-label={`Spent in total ${usd(data.total)}`}
      title={`Spent in total: ${usd(data.total)}\nAgents ${usd(data.agents)} · watchman ${usd(data.watchman)} · doctor ${usd(data.doctor)} · prompt reviews ${usd(data.reviews)}\nToday ${usd(data.today)} · last 7 days ${usd(data.week)}`}
      style={{
        fontSize: 12,
        border: "1px solid var(--btnline)",
        borderRadius: 999,
        padding: "6px 12px",
        color: "var(--muted)",
        textDecoration: "none",
        whiteSpace: "nowrap",
      }}
    >
      {usd(data.total)} spent
    </Link>
  );
}

function Brand({ theme }: { theme: Theme }) {
  return (
    <Link to="/" aria-label="yagura, the watch" style={{ display: "flex", alignItems: "center", gap: 10, color: "var(--text)", textDecoration: "none" }}>
      <img src={theme === "night" ? markDark : markLight} alt="" width={36} height={37} style={{ display: "block" }} />
      <span className="serif" style={{ fontSize: 17, letterSpacing: ".12em" }}>
        yagura
      </span>
    </Link>
  );
}

function NavLinks({ path, tour }: { path: string; tour?: boolean }) {
  return (
    <>
      {NAV.map((n) => (
        <Link
          key={n.to}
          to={n.to}
          data-tour={tour ? n.to.slice(1) || "watch" : undefined}
          aria-current={n.match(path) ? "page" : undefined}
          className="hdr-link"
        >
          {n.label}
        </Link>
      ))}
    </>
  );
}

function Header() {
  const path = usePath();
  const [theme, toggle] = useTheme();
  // The full bar if it fits on one line, then a tighter one, then the menu. What fits depends on the content (the spend, the host, whether "notify me" shows), so the bar is measured.
  const bar = useRef<HTMLElement>(null);
  const pin = usePinnedHeight("--nav-h");
  const setBar = useCallback(
    (el: HTMLElement | null) => {
      bar.current = el;
      return pin(el);
    },
    [pin],
  );
  const [mode, setMode] = useState<"full" | "compact" | "menu">("full");
  const needs = useRef({ full: 0, compact: 0 });
  useLayoutEffect(() => {
    const el = bar.current;
    if (!el) return;
    const fit = () => {
      const over = el.scrollWidth > el.clientWidth + 1;
      if (mode === "full" && over) {
        needs.current.full = el.scrollWidth;
        setMode("compact");
      } else if (mode === "compact" && over) {
        needs.current.compact = el.scrollWidth;
        setMode("menu");
      } else if (mode === "compact" && el.clientWidth >= needs.current.full) setMode("full");
      else if (mode === "menu" && el.clientWidth >= needs.current.compact) setMode("compact");
    };
    const watch = new ResizeObserver(fit);
    watch.observe(el);
    fit();
    return () => watch.disconnect();
  });
  const narrow = mode === "menu";
  const [menu, setMenu] = useState(false);
  const waiting = useApi<BellItem[]>("/api/bell").data?.length ?? 0;
  const health = useApi<{ ok: boolean; home: string }>("/api/health");
  const mobile = useMediaQuery(MOBILE);
  useEffect(() => {
    if (mobile || tourSeen(localStorage)) return;
    markTourSeen(localStorage);
    const t = setTimeout(startTour, 800);
    return () => clearTimeout(t);
  }, [mobile]);
  useEffect(() => setMenu(false), [path, narrow]);
  // Search lives in the menu on a narrow screen: its icon, and the / key, open the menu with the search field focused.
  const openMenu = (search = false) => {
    setMenu(true);
    if (search) setTimeout(() => document.getElementById("search")?.focus(), 80);
  };
  useEffect(() => {
    if (!narrow) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || (e.target as HTMLElement | null)?.closest("input, textarea, select, [contenteditable=true]")) return;
      e.preventDefault();
      openMenu(true);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [narrow]);
  const offline = useAnyOffline();
  const unreachable = offline || health.error !== null;
  const host = (
    <span className="mono hdr-host" style={{ fontSize: 12, color: unreachable ? "var(--bell-text)" : "var(--muted)" }}>
      {unreachable ? "daemon unreachable" : location.host}
    </span>
  );
  const help = mobile ? null : (
    <button
      type="button"
      data-tour="help"
      onClick={startTour}
      aria-label="Show the tour of how yagura works"
      title="How yagura works"
      className="mono hdr-round"
    >
      ?
    </button>
  );
  const themeButton = (
    <button
      type="button"
      onClick={toggle}
      aria-label={theme === "night" ? "Switch to daybreak theme" : "Switch to night theme"}
      className="mono hdr-pill hdr-theme"
    >
      {theme === "night" ? "☾" : "☀"}
      <span className="hdr-theme-label">{theme === "night" ? " night · daybreak" : " daybreak · night"}</span>
    </button>
  );
  if (narrow)
    return (
      <header ref={setBar} className="hdr hdr-narrow">
        <Brand theme={theme} />
        <span style={{ flex: 1 }} />
        <BellAlert />
        <button type="button" className="hdr-burger" aria-label="Search" aria-haspopup="dialog" onClick={() => openMenu(true)}>
          <SearchIcon size={20} strokeWidth={1.75} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="hdr-burger"
          aria-label={waiting > 0 ? `Open the menu, ${waiting} ${waiting === 1 ? "needs" : "need"} you` : "Open the menu"}
          aria-expanded={menu}
          aria-controls="main-menu"
          onClick={() => openMenu()}
        >
          <Menu size={22} strokeWidth={1.75} aria-hidden="true" />
          {waiting > 0 && <span className="hdr-dot" aria-hidden="true" />}
        </button>
        <Slideout id="main-menu" open={menu} onClose={() => setMenu(false)} label="Menu">
          {waiting > 0 && (
            <Link to="/" className="menu-needs">
              {waiting} {waiting === 1 ? "needs" : "need"} you →
            </Link>
          )}
          <nav aria-label="Main" className="menu-nav">
            <NavLinks path={path} tour />
          </nav>
          <SearchBox />
          <div className="menu-tools">
            {host}
            <CostPill />
          </div>
          <div className="menu-tools">
            {help}
            {themeButton}
          </div>
        </Slideout>
      </header>
    );
  return (
    <header ref={setBar} className={mode === "compact" ? "hdr hdr-compact" : "hdr"}>
      <Brand theme={theme} />
      <nav aria-label="Main" className="hdr-nav">
        <NavLinks path={path} tour />
      </nav>
      <SearchBox />
      {host}
      <BellAlert />
      <CostPill />
      {help}
      {themeButton}
    </header>
  );
}

function Routes() {
  const path = usePath();
  let m: RegExpExecArray | null;
  if (path === "/") return <Home />;
  if (path === "/projects") return <Projects />;
  if (path === "/projects/new") return <NewProject />;
  if (path === "/agents") return <Agents />;
  if (path === "/gates") return <Gates />;
  if (path === "/repos") return <Repos />;
  if (path === "/environments") return <Environments />;
  if (path === "/settings") return <Settings />;
  if (path === "/search") return <Search />;
  if ((m = /^\/talk(?:\/(\d+))?\/?$/.exec(path))) return <Talk threadId={m[1] ? Number(m[1]) : null} />;
  if ((m = /^\/a\/(\d+)\/?$/.exec(path))) return <Agent key={m[1]} attemptId={Number(m[1])} />;
  if ((m = /^\/p\/([a-z][a-z0-9-]*)\/spec\/?$/.exec(path)))
    return (
      <Suspense
        fallback={
          <main style={{ padding: 36 }} className="muted">
            Loading the editor…
          </main>
        }
      >
        <Spec key={m[1]} projectId={m[1]!} />
      </Suspense>
    );
  if (path === "/prompts") return <Prompts key={path} projectId={null} />;
  if ((m = /^\/p\/([a-z][a-z0-9-]*)\/graph\/?$/.exec(path))) return <Graph key={m[1]} id={m[1]!} />;
  if ((m = /^\/p\/([a-z][a-z0-9-]*)\/prompts\/?$/.exec(path))) return <Prompts key={path} projectId={m[1]!} />;
  if ((m = /^\/p\/([a-z][a-z0-9-]*)\/a\/(\d+)\/?$/.exec(path))) return <AgentByNo key={path} projectId={m[1]!} agentNo={Number(m[2])} />;
  if ((m = /^\/p\/([a-z][a-z0-9-]*)\/u\/(\d+)\/(\d+)\/?$/.exec(path))) return <UnitAgent projectId={m[1]!} seq={Number(m[2])} n={Number(m[3])} />;
  if ((m = /^\/p\/([a-z][a-z0-9-]*)\/u\/(\d+)\/?$/.exec(path))) return <Unit key={path} projectId={m[1]!} seq={Number(m[2])} />;
  if ((m = /^\/p\/([a-z][a-z0-9-]*)\/?$/.exec(path))) return <Project id={m[1]!} />;
  if ((m = /^\/e\/([a-z][a-z0-9-]*)\/?$/.exec(path))) return <Environment key={m[1]} id={m[1]!} />;
  if ((m = /^\/d\/(\d+)\/?$/.exec(path))) return <DoctorRun key={m[1]} id={Number(m[1])} />;
  if ((m = /^\/r\/([a-z][a-z0-9-]*)\/?$/.exec(path)))
    return (
      <Suspense
        fallback={
          <main style={{ padding: 36 }} className="muted">
            Loading the editor…
          </main>
        }
      >
        <Repo key={m[1]} id={m[1]!} />
      </Suspense>
    );
  return (
    <main style={{ padding: 36 }}>
      <h1 className="serif">Nothing here</h1>
      <Link to="/">Back to the watch</Link>
    </main>
  );
}

export function App() {
  const live = useLiveVersion();
  if (useNeedsToken()) return <TokenGate />;
  return (
    <LiveContext.Provider value={live}>
      <ProjectNames>
        <Header />
        <Routes />
      </ProjectNames>
    </LiveContext.Provider>
  );
}
