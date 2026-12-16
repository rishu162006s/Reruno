import { useEffect, useMemo, useState } from "react";

type Tab = "Overview" | "Repositories" | "CI reports";
type TestStatus = "Detected" | "Fixed";

type FlakyTest = {
  name: string;
  file: string;
  status: TestStatus;
  failureRate: string;
  lastSeen: string;
  cause: string;
};

type Repository = {
  name: string;
  owner: string;
  initials: string;
  color: string;
  description: string;
  language: string;
  flaky: number;
  fixed: number;
  ciRuns: number;
  successRate: number;
  tests: FlakyTest[];
};

const repositories: Repository[] = [
  {
    name: "reruno",
    owner: "rishu162006s",
    initials: "R",
    color: "violet",
    description: "Catch flaky tests before they slow your team down.",
    language: "TypeScript",
    flaky: 4,
    fixed: 7,
    ciRuns: 128,
    successRate: 96.8,
    tests: [
      { name: "should retry a failed request", file: "src/api/retry.test.ts", status: "Detected", failureRate: "18.4%", lastSeen: "12 min ago", cause: "Race condition" },
      { name: "renders results in order", file: "src/results/list.test.tsx", status: "Detected", failureRate: "9.2%", lastSeen: "1 hour ago", cause: "Order dependent" },
      { name: "refreshes access token", file: "src/auth/token.test.ts", status: "Detected", failureRate: "6.1%", lastSeen: "3 hours ago", cause: "Timer sensitivity" },
      { name: "clears cached response", file: "src/cache/store.test.ts", status: "Detected", failureRate: "3.7%", lastSeen: "Yesterday", cause: "Shared state" },
      { name: "handles concurrent updates", file: "src/state/update.test.ts", status: "Fixed", failureRate: "0%", lastSeen: "Fixed 2 days ago", cause: "Shared state" },
      { name: "loads dashboard data", file: "src/dashboard/data.test.ts", status: "Fixed", failureRate: "0%", lastSeen: "Fixed 5 days ago", cause: "Unawaited promise" },
    ],
  },
  {
    name: "reruno-dashboard",
    owner: "rishu162006s",
    initials: "D",
    color: "blue",
    description: "A clear view of every test run and investigation.",
    language: "TypeScript",
    flaky: 2,
    fixed: 3,
    ciRuns: 84,
    successRate: 98.1,
    tests: [
      { name: "shows the latest investigation", file: "src/views/overview.test.tsx", status: "Detected", failureRate: "7.5%", lastSeen: "28 min ago", cause: "Timer sensitivity" },
      { name: "filters repositories by name", file: "src/views/repos.test.tsx", status: "Detected", failureRate: "4.3%", lastSeen: "2 hours ago", cause: "Shared state" },
      { name: "opens report download", file: "src/views/reports.test.tsx", status: "Fixed", failureRate: "0%", lastSeen: "Fixed 1 day ago", cause: "Unawaited promise" },
    ],
  },
  {
    name: "flakehunter-demo",
    owner: "rishu162006s",
    initials: "F",
    color: "orange",
    description: "A collection of planted flaky tests for evaluation.",
    language: "JavaScript",
    flaky: 1,
    fixed: 5,
    ciRuns: 63,
    successRate: 99.2,
    tests: [
      { name: "resolves after a random delay", file: "tests/timing.spec.js", status: "Detected", failureRate: "2.6%", lastSeen: "4 hours ago", cause: "Random timing" },
      { name: "shares state between examples", file: "tests/state.spec.js", status: "Fixed", failureRate: "0%", lastSeen: "Fixed 1 week ago", cause: "Shared state" },
    ],
  },
  {
    name: "api-service",
    owner: "rishu162006s",
    initials: "A",
    color: "green",
    description: "API and webhook processing services.",
    language: "TypeScript",
    flaky: 0,
    fixed: 2,
    ciRuns: 42,
    successRate: 100,
    tests: [
      { name: "returns a valid webhook response", file: "src/webhooks/handler.test.ts", status: "Fixed", failureRate: "0%", lastSeen: "Fixed 3 days ago", cause: "Race condition" },
    ],
  },
];

const reportRuns = [
  { repo: "reruno", branch: "main", sha: "4f83c2a", status: "Passed", tests: 246, date: "Today, 10:42 AM", duration: "2m 18s" },
  { repo: "reruno-dashboard", branch: "main", sha: "a77e109", status: "Passed", tests: 184, date: "Today, 9:18 AM", duration: "1m 46s" },
  { repo: "flakehunter-demo", branch: "feature/parallel-runs", sha: "cf12bd8", status: "Flaky", tests: 97, date: "Yesterday, 4:32 PM", duration: "3m 06s" },
  { repo: "api-service", branch: "main", sha: "e35b1af", status: "Passed", tests: 128, date: "Yesterday, 2:05 PM", duration: "1m 54s" },
  { repo: "reruno", branch: "fix/token-refresh", sha: "8a0d21c", status: "Passed", tests: 246, date: "Dec 14, 11:20 AM", duration: "2m 23s" },
];

function Icon({ name, size = 18 }: { name: string; size?: number }) {
  const paths: Record<string, React.ReactNode> = {
    grid: <><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /></>,
    repo: <><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v17H6.5A2.5 2.5 0 0 1 4 17.5z" /><path d="M4 6h12M8 3v17" /></>,
    file: <><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6M8 13h8M8 17h8" /></>,
    search: <><circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" /></>,
    bell: <><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9" /><path d="M10 21h4" /></>,
    chevron: <path d="m9 18 6-6-6-6" />,
    down: <path d="m7 10 5 5 5-5" />,
    arrow: <><path d="M7 17 17 7M7 7h10v10" /></>,
    check: <path d="m5 12 4 4L19 6" />,
    clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
    download: <><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path d="m7 10 5 5 5-5M12 15V3" /></>,
    github: <><path d="M9 19c-4.3 1.4-4.3-2.5-6-3m12 6v-3.87a3.37 3.37 0 0 0-.94-2.61c3.14-.35 6.44-1.54 6.44-7A5.44 5.44 0 0 0 19 4.77 5.07 5.07 0 0 0 18.91 1S17.73.65 15 2.48a13.38 13.38 0 0 0-7 0C5.27.65 4.09 1 4.09 1A5.07 5.07 0 0 0 4 4.77a5.44 5.44 0 0 0-1.5 3.78c0 5.42 3.3 6.61 6.44 7A3.37 3.37 0 0 0 8 18.13V22" /></>,
    pulse: <><path d="M3 12h4l3-9 4 18 3-9h4" /></>,
    more: <><circle cx="5" cy="12" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="19" cy="12" r="1" /></>,
  };
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">{paths[name] ?? paths.grid}</svg>;
}

function Brand({ compact = false }: { compact?: boolean }) {
  return <div className={`brand ${compact ? "brand-compact" : ""}`}><span className="brand-mark"><Icon name="pulse" size={20} /></span><span>reruno</span></div>;
}

function Login({ onLogin }: { onLogin: () => void }) {
  return (
    <main className="login-page">
      <header className="login-header"><Brand /><span className="login-header-note">Flaky tests, figured out.</span></header>
      <div className="login-layout">
        <section className="login-copy">
          <div className="eyebrow"><span className="eyebrow-dot" /> YOUR CI, WITHOUT THE GUESSWORK</div>
          <h1>Ship with<br /><span>confidence.</span></h1>
          <p className="login-description">Reruno finds flaky tests, reproduces them, and helps your team get back to shipping.</p>
          <div className="login-highlights">
            <div className="highlight"><span className="highlight-icon purple"><Icon name="pulse" /></span><span><strong>Catch flakes early</strong><small>Spot unreliable tests across every run.</small></span></div>
            <div className="highlight"><span className="highlight-icon mint"><Icon name="check" /></span><span><strong>Know what to fix</strong><small>Get a clear cause, not another retry.</small></span></div>
            <div className="highlight"><span className="highlight-icon blue"><Icon name="repo" /></span><span><strong>Keep CI moving</strong><small>See your repositories at a glance.</small></span></div>
          </div>
          <div className="login-proof"><div className="avatar-stack"><span>JD</span><span>MK</span><span>AL</span><span>+</span></div><span>Built for teams that care about <strong>reliable tests.</strong></span></div>
        </section>
        <section className="login-card">
          <div className="login-card-top"><div className="login-card-icon"><Icon name="github" size={23} /></div><span className="demo-pill"><span /> DEMO MODE</span></div>
          <h2>Welcome to Reruno</h2>
          <p>Sign in with GitHub to see your testing dashboard.</p>
          <button className="github-button" onClick={onLogin}><Icon name="github" size={19} />Continue with GitHub<span className="button-arrow"><Icon name="arrow" size={16} /></span></button>
          <div className="login-divider"><span>DEMO ACCOUNT</span></div>
          <div className="demo-account"><span className="demo-avatar">R</span><span><strong>rishu162006s</strong><small>GitHub demo profile · 4 repositories</small></span><span className="demo-check"><Icon name="check" size={14} /></span></div>
          <button className="demo-link" onClick={onLogin}>Explore the dashboard <Icon name="chevron" size={15} /></button>
          <div className="login-privacy"><span className="privacy-lock">⌑</span> Demo sign-in only. GitHub OAuth is not connected yet.</div>
        </section>
      </div>
      <footer className="login-footer"><span>© 2025 Reruno</span><span>Make every test count.</span><span className="footer-status"><i /> All systems operational</span></footer>
      <div className="login-decoration decoration-one" /><div className="login-decoration decoration-two" />
    </main>
  );
}

function StatusBadge({ status }: { status: string }) {
  const className = status.toLowerCase().replace(/\s+/g, "-");
  return <span className={`status-badge ${className}`}><i />{status}</span>;
}

function MiniBars({ values, color = "purple" }: { values: number[]; color?: string }) {
  const max = Math.max(...values);
  return <div className={`mini-bars ${color}`}>{values.map((value, index) => <span key={index} style={{ height: `${Math.max(14, (value / max) * 100)}%` }} />)}</div>;
}

function ReportDownload({ run }: { run: typeof reportRuns[number] }) {
  const repository = repositories.find((item) => item.name === run.repo)!;
  const failures = run.status === "Flaky" ? 1 : 0;
  const durationSeconds = run.duration.split(" ").reduce((total, part) => {
    const value = Number.parseInt(part, 10);
    return total + (part.endsWith("m") ? value * 60 : part.endsWith("s") ? value : 0);
  }, 0);
  const escapeXml = (value: string) => value.replace(/[<>&"']/g, (character) => ({
    "<": "&lt;",
    ">": "&gt;",
    "&": "&amp;",
    '"': "&quot;",
    "'": "&apos;",
  })[character]!);
  const testCases = Array.from({ length: run.tests }, (_, index) => {
    const test = repository.tests[index % repository.tests.length];
    const isFailure = failures > 0 && index === 0;
    const name = index < repository.tests.length ? test.name : `demo test case ${index + 1}`;
    const file = index < repository.tests.length ? test.file : "tests/demo/generated.test.ts";
    const failure = isFailure ? `<failure message="${escapeXml(test.cause)}">${escapeXml(test.failureRate)} intermittent failure rate</failure>` : "";
    return `    <testcase classname="${escapeXml(file)}" name="${escapeXml(name)}" time="0.08">${failure}</testcase>`;
  });
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="${escapeXml(run.repo)}" tests="${run.tests}" failures="${failures}" time="${durationSeconds}">\n  <testsuite name="${escapeXml(run.repo)} CI" tests="${run.tests}" failures="${failures}" time="${durationSeconds}">\n${testCases.join("\n")}\n  </testsuite>\n</testsuites>\n`;
  const download = () => {
    const blob = new Blob([xml], { type: "application/xml" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${run.repo}-${run.sha}-junit.xml`;
    anchor.click();
    URL.revokeObjectURL(url);
  };
  return <button className="icon-button download-button" aria-label={`Download XML report for ${run.repo} ${run.sha}`} onClick={download}><Icon name="download" size={16} /></button>;
}

function App() {
  const [signedIn, setSignedIn] = useState(() => localStorage.getItem("reruno-demo-auth") === "signed-in");
  const [tab, setTab] = useState<Tab>("Overview");
  const [selectedRepo, setSelectedRepo] = useState<Repository | null>(null);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<"All tests" | TestStatus>("All tests");
  const [period, setPeriod] = useState("Last 7 days");
  const [toast, setToast] = useState("");

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(""), 2600);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const filteredRepositories = useMemo(
    () => repositories.filter((repo) => `${repo.name} ${repo.description}`.toLowerCase().includes(search.toLowerCase())),
    [search],
  );

  const signIn = () => {
    localStorage.setItem("reruno-demo-auth", "signed-in");
    setSignedIn(true);
  };
  const signOut = () => {
    localStorage.removeItem("reruno-demo-auth");
    setSignedIn(false);
    setSelectedRepo(null);
  };
  const openRepository = (repo: Repository) => {
    setSelectedRepo(repo);
    setTab("Repositories");
  };
  const goToTab = (nextTab: Tab) => {
    setTab(nextTab);
    if (nextTab !== "Repositories") setSelectedRepo(null);
  };

  if (!signedIn) return <Login onLogin={signIn} />;

  const displayName = "rishu162006s";
  const visibleTests = selectedRepo?.tests.filter((test) => (filter === "All tests" || test.status === filter) && `${test.name} ${test.file} ${test.cause}`.toLowerCase().includes(search.toLowerCase())) ?? [];

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="sidebar-brand"><Brand /></div>
        <div className="workspace-label">WORKSPACE</div>
        <button className="workspace-switch"><span className="workspace-avatar">R</span><span><strong>{displayName}</strong><small>Personal workspace</small></span><Icon name="down" size={15} /></button>
        <div className="nav-label">MENU</div>
        <nav className="side-nav" aria-label="Main navigation">
          {(["Overview", "Repositories", "CI reports"] as Tab[]).map((item) => <button key={item} className={`nav-item ${tab === item ? "active" : ""}`} onClick={() => goToTab(item)}><Icon name={item === "Overview" ? "grid" : item === "Repositories" ? "repo" : "file"} /><span>{item}</span>{item === "Repositories" && <span className="nav-count">{repositories.length}</span>}</button>)}
        </nav>
        <div className="sidebar-spacer" />
        <div className="quota-card"><div className="quota-title"><span>Monthly quota</span><span className="quota-icon"><Icon name="pulse" size={15} /></span></div><div className="quota-numbers"><strong>72</strong><span>of 100 investigations left</span></div><div className="quota-track"><span /></div><small>Resets on Jan 1, 2026</small><button onClick={() => setToast("You’re on the Demo plan.")}>View plan details <Icon name="arrow" size={13} /></button></div>
        <div className="sidebar-bottom"><button className="help-link" onClick={() => setToast("Help center is coming soon.")}>? <span>Help & support</span><Icon name="arrow" size={13} /></button><button className="profile-button" onClick={signOut}><span className="profile-avatar">R</span><span><strong>{displayName}</strong><small>Demo account</small></span><Icon name="more" size={18} /></button></div>
      </aside>

      <main className="main-area">
        <header className="topbar"><div className="breadcrumb"><span>Workspace</span><Icon name="chevron" size={14} /><strong>{selectedRepo ? selectedRepo.name : tab}</strong></div><div className="topbar-actions"><span className="topbar-demo"><i /> Demo data</span><button className="icon-button notification-button" aria-label="Notifications" onClick={() => setToast("You’re all caught up.")}><Icon name="bell" size={18} /><i /></button><button className="topbar-avatar" onClick={signOut} title="Sign out of demo account">R</button></div></header>
        <div className="page-content">
          {tab === "Overview" && <Overview displayName={displayName} period={period} setPeriod={setPeriod} openRepository={openRepository} setToast={setToast} />}
          {tab === "Repositories" && <RepositoriesPage repos={filteredRepositories} selectedRepo={selectedRepo} onSelect={setSelectedRepo} search={search} setSearch={setSearch} filter={filter} setFilter={setFilter} visibleTests={visibleTests} setToast={setToast} />}
          {tab === "CI reports" && <ReportsPage search={search} setSearch={setSearch} setToast={setToast} />}
        </div>
      </main>
      {toast && <div className="toast"><span className="toast-check"><Icon name="check" size={14} /></span>{toast}</div>}
    </div>
  );
}

function Overview({ displayName, period, setPeriod, openRepository, setToast }: { displayName: string; period: string; setPeriod: (period: string) => void; openRepository: (repo: Repository) => void; setToast: (message: string) => void }) {
  const flakyCount = repositories.reduce((sum, repo) => sum + repo.flaky, 0);
  const fixedCount = repositories.reduce((sum, repo) => sum + repo.fixed, 0);
  const totalRuns = repositories.reduce((sum, repo) => sum + repo.ciRuns, 0);
  return <>
    <div className="page-heading"><div><div className="date-line">MONDAY, DECEMBER 15, 2025 <span className="heading-dot" /> GOOD MORNING</div><h1>Good morning, <span>{displayName}</span> <span className="wave">✦</span></h1><p>Here’s what’s happening across your repositories.</p></div><div className="heading-actions"><select value={period} onChange={(event) => setPeriod(event.target.value)} aria-label="Dashboard time period"><option>Last 7 days</option><option>Last 30 days</option><option>All time</option></select><button className="primary-button" onClick={() => setToast("GitHub repository sync is demo-only right now.")}><Icon name="github" size={16} /> Sync GitHub</button></div></div>
    <div className="metrics-grid">
      <MetricCard title="Flaky tests detected" value={flakyCount.toString()} note={<><span className="metric-trend down-trend">↓ 18%</span> vs. last week</>} icon="pulse" tone="violet" bars={[23, 38, 29, 47, 38, 72, 53, 78, 60, 85, 67, 94]} />
      <MetricCard title="Tests fixed" value={fixedCount.toString()} note={<><span className="metric-trend up-trend">↑ 4</span> this week</>} icon="check" tone="mint" bars={[28, 22, 35, 44, 32, 54, 48, 62, 46, 74, 83, 91]} />
      <MetricCard title="CI runs analyzed" value={totalRuns.toString()} note={<><span className="metric-trend up-trend">↑ 12.6%</span> vs. last week</>} icon="clock" tone="blue" bars={[38, 44, 36, 55, 47, 61, 58, 72, 65, 80, 71, 96]} />
      <div className="metric-card quota-metric"><div className="metric-card-head"><span>Investigation quota</span><span className="metric-icon quota-tone"><Icon name="pulse" size={17} /></span></div><div className="quota-metric-number"><strong>72</strong><span>/ 100</span></div><p><strong>72 investigations left</strong><span> · resets in 16 days</span></p><div className="quota-track"><span /></div><div className="quota-caption"><span>28 used</span><span>Monthly plan</span></div></div>
    </div>
    <div className="content-grid">
      <section className="panel activity-panel"><div className="panel-heading"><div><h2>Flakiness activity</h2><p>Detected tests over time</p></div><button className="select-button" onClick={() => setToast("Showing activity for the last 7 days.")}>Last 7 days <Icon name="down" size={14} /></button></div><div className="chart-legend"><span><i className="legend-purple" /> Detected</span><span><i className="legend-mint" /> Fixed</span></div><div className="chart"><div className="chart-y-labels"><span>12</span><span>9</span><span>6</span><span>3</span><span>0</span></div><div className="chart-main"><div className="chart-grid"><i /><i /><i /><i /><i /></div><svg className="chart-lines" viewBox="0 0 700 190" preserveAspectRatio="none" role="img" aria-label="Flaky tests detected and fixed during the last seven days"><defs><linearGradient id="detectedFill" x1="0" x2="0" y1="0" y2="1"><stop offset="0%" stopColor="#7965e9" stopOpacity=".16" /><stop offset="100%" stopColor="#7965e9" stopOpacity="0" /></linearGradient></defs><path d="M0 148 C35 136 50 130 90 137 S147 92 190 109 S250 66 290 87 S350 75 390 88 S445 45 490 60 S550 53 590 68 S650 24 700 36 L700 190 L0 190 Z" fill="url(#detectedFill)" /><path d="M0 148 C35 136 50 130 90 137 S147 92 190 109 S250 66 290 87 S350 75 390 88 S445 45 490 60 S550 53 590 68 S650 24 700 36" fill="none" stroke="#7662dc" strokeWidth="3" vectorEffect="non-scaling-stroke" /><path d="M0 174 C45 164 55 156 90 162 S150 147 190 154 S250 124 290 137 S350 129 390 140 S455 110 490 121 S555 114 590 128 S656 92 700 103" fill="none" stroke="#49b99a" strokeWidth="2.5" strokeDasharray="5 6" vectorEffect="non-scaling-stroke" /></svg><div className="chart-x-labels"><span>Dec 09</span><span>Dec 10</span><span>Dec 11</span><span>Dec 12</span><span>Dec 13</span><span>Dec 14</span><span>Dec 15</span></div></div></div></section>
      <section className="panel repo-panel"><div className="panel-heading"><div><h2>Your repositories</h2><p>{repositories.length} repositories connected</p></div><button className="text-button" onClick={() => openRepository(repositories[0])}>View all <Icon name="arrow" size={14} /></button></div><div className="repo-list">{repositories.slice(0, 4).map((repo) => <button className="repo-row" key={repo.name} onClick={() => openRepository(repo)}><RepoAvatar repo={repo} /><span className="repo-row-info"><strong>{repo.name}</strong><small><span className={`language-dot ${repo.color}`} />{repo.language}</small></span><span className="repo-flaky-count"><b className={repo.flaky ? "count-warn" : "count-good"}>{repo.flaky}</b><small>flaky</small></span><Icon name="chevron" size={16} /></button>)}</div><button className="connect-repo-button" onClick={() => setToast("GitHub repository installation is demo-only right now.")}>＋ Connect a repository</button></section>
    </div>
    <section className="panel recent-panel"><div className="panel-heading"><div><h2>Recent investigations</h2><p>Latest test activity across all repositories</p></div><button className="text-button" onClick={() => openRepository(repositories[0])}>See all tests <Icon name="arrow" size={14} /></button></div><div className="table-scroll"><table><thead><tr><th>TEST</th><th>REPOSITORY</th><th>FAILURE RATE</th><th>LAST SEEN</th><th>STATUS</th><th /></tr></thead><tbody>{repositories.flatMap((repo) => repo.tests.filter((test) => test.status === "Detected").map((test) => ({ repo, test }))).slice(0, 4).map(({ repo, test }) => <tr key={`${repo.name}-${test.name}`}><td><strong className="test-name">{test.name}</strong><small className="test-file">{test.file}</small></td><td><button className="table-repo" onClick={() => openRepository(repo)}><RepoAvatar repo={repo} small />{repo.name}</button></td><td><span className="failure-rate">{test.failureRate}</span></td><td className="muted-cell">{test.lastSeen}</td><td><StatusBadge status="Investigating" /></td><td><button className="icon-button row-more" aria-label={`More actions for ${test.name}`} onClick={() => setToast(`${test.name}: ${test.cause}`)}><Icon name="more" /></button></td></tr>)}</tbody></table></div></section>
    <div className="overview-footnote"><span><i /> All systems operational</span><span>Last synced just now</span></div>
  </>;
}

function MetricCard({ title, value, note, icon, tone, bars }: { title: string; value: string; note: React.ReactNode; icon: string; tone: string; bars: number[] }) {
  return <div className="metric-card"><div className="metric-card-head"><span>{title}</span><span className={`metric-icon ${tone}-tone`}><Icon name={icon} size={17} /></span></div><div className="metric-value">{value}</div><div className="metric-bottom"><div className="metric-note">{note}</div><MiniBars values={bars} color={tone} /></div></div>;
}

function RepoAvatar({ repo, small = false }: { repo: Repository; small?: boolean }) {
  return <span className={`repo-avatar ${repo.color} ${small ? "small" : ""}`}>{repo.initials}</span>;
}

function RepositoriesPage({ repos, selectedRepo, onSelect, search, setSearch, filter, setFilter, visibleTests, setToast }: { repos: Repository[]; selectedRepo: Repository | null; onSelect: (repo: Repository | null) => void; search: string; setSearch: (value: string) => void; filter: "All tests" | TestStatus; setFilter: (value: "All tests" | TestStatus) => void; visibleTests: FlakyTest[]; setToast: (message: string) => void }) {
  if (selectedRepo) {
    const successfulCiRuns = Math.round(selectedRepo.ciRuns * selectedRepo.successRate / 100);
    return <div className="repo-detail-page">
    <button className="back-button" onClick={() => onSelect(null)}>← <span>All repositories</span></button>
    <div className="repo-detail-heading"><div className="repo-detail-identity"><RepoAvatar repo={selectedRepo} /><div><div className="repo-owner">{selectedRepo.owner} /</div><h1>{selectedRepo.name}</h1><p>{selectedRepo.description}</p></div></div><button className="outline-button" onClick={() => setToast("Opening the GitHub repository is demo-only.")}><Icon name="github" size={16} /> View on GitHub <Icon name="arrow" size={14} /></button></div>
    <div className="repo-detail-stats"><div><span>Flaky tests detected</span><strong className="text-purple">{selectedRepo.flaky}</strong><small>Currently unresolved</small></div><div><span>Tests fixed</span><strong className="text-green">{selectedRepo.fixed}</strong><small>Marked as resolved</small></div><div><span>Successful CI runs</span><strong>{successfulCiRuns}</strong><small>{selectedRepo.successRate}% success rate</small></div><div><span>Default branch</span><strong className="branch-value"><i /> main</strong><small>Last run 12 minutes ago</small></div></div>
    <section className="panel repo-tests-panel"><div className="panel-heading"><div><h2>Test health</h2><p>Flaky tests detected and resolved for this repository</p></div><button className="outline-button compact" onClick={() => setToast("Showing all CI runs for this repository.")}><Icon name="pulse" size={15} /> CI run history</button></div>
      <div className="repo-test-toolbar"><div className="search-box"><Icon name="search" size={17} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search tests..." aria-label="Search tests" /></div><div className="filter-group">{(["All tests", "Detected", "Fixed"] as const).map((item) => <button key={item} className={filter === item ? "selected" : ""} onClick={() => setFilter(item)}>{item}{item === "Detected" && <b>{selectedRepo.flaky}</b>}{item === "Fixed" && <b>{selectedRepo.fixed}</b>}</button>)}</div></div>
      <div className="table-scroll"><table><thead><tr><th>TEST</th><th>CAUSE</th><th>FAILURE RATE</th><th>LAST SEEN</th><th>STATUS</th><th /></tr></thead><tbody>{visibleTests.map((test) => <tr key={test.name}><td><strong className="test-name">{test.name}</strong><small className="test-file">{test.file}</small></td><td><span className="cause-chip">{test.cause}</span></td><td><span className={test.status === "Fixed" ? "muted-cell" : "failure-rate"}>{test.failureRate}</span></td><td className="muted-cell">{test.lastSeen}</td><td><StatusBadge status={test.status} /></td><td><button className="icon-button row-more" aria-label={`Details for ${test.name}`} onClick={() => setToast(`${test.name} · ${test.cause}`)}><Icon name="more" /></button></td></tr>)}</tbody></table>{visibleTests.length === 0 && <div className="empty-state"><span className="empty-icon"><Icon name="search" size={22} /></span><strong>No tests found</strong><p>Try a different search or status filter.</p></div>}</div>
    </section>
    <div className="success-callout"><span className="success-callout-icon"><Icon name="check" size={17} /></span><span><strong>{successfulCiRuns} successful CI runs</strong><small>Runs with no flaky test failures are counted as successful.</small></span><span className="success-rate">{selectedRepo.successRate}% success rate</span></div>
  </div>;
  }
  return <>
    <div className="page-heading"><div><div className="date-line">WORKSPACE <span className="heading-dot" /> REPOSITORY HEALTH</div><h1>Your repositories</h1><p>Monitor flaky tests and CI health across your connected repositories.</p></div><button className="primary-button" onClick={() => setToast("GitHub repository installation is demo-only right now.")}>＋ Connect repository</button></div>
    <div className="repo-page-toolbar"><div className="search-box"><Icon name="search" size={17} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search repositories..." aria-label="Search repositories" /></div><span className="repo-total">{repos.length} repositories connected</span></div>
    <div className="repository-grid">{repos.map((repo) => <button className="repository-card" key={repo.name} onClick={() => onSelect(repo)}><div className="repository-card-head"><RepoAvatar repo={repo} /><span className="repo-private"><span /> Private <Icon name="chevron" size={15} /></span></div><h2>{repo.owner} / <strong>{repo.name}</strong></h2><p>{repo.description}</p><div className="repository-meta"><span><i className={`language-dot ${repo.color}`} />{repo.language}</span><span><Icon name="clock" size={14} /> Updated recently</span></div><div className="repository-card-stats"><span><b className={repo.flaky ? "count-warn" : "count-good"}>{repo.flaky}</b> flaky</span><span><b className="count-good">{repo.fixed}</b> fixed</span><span><b>{repo.ciRuns}</b> CI runs</span></div><div className="repository-card-footer"><span className="card-health"><i /> {repo.successRate}% CI success</span><span>Open repository <Icon name="arrow" size={14} /></span></div></button>)}</div>
    {repos.length === 0 && <div className="empty-state panel"><span className="empty-icon"><Icon name="search" size={22} /></span><strong>No repositories found</strong><p>Try another repository name.</p></div>}
  </>;
}

function ReportsPage({ search, setSearch, setToast }: { search: string; setSearch: (value: string) => void; setToast: (message: string) => void }) {
  const filteredRuns = reportRuns.filter((run) => `${run.repo} ${run.branch} ${run.sha} ${run.status}`.toLowerCase().includes(search.toLowerCase()));
  return <>
    <div className="page-heading"><div><div className="date-line">ARTIFACT LIBRARY <span className="heading-dot" /> CI PIPELINE</div><h1>CI reports</h1><p>Download complete JUnit XML reports from your pipeline runs.</p></div><button className="outline-button" onClick={() => setToast("Reports are generated from the demo CI run data.")}><Icon name="file" size={16} /> About XML reports</button></div>
    <div className="reports-summary"><div className="reports-summary-icon"><Icon name="file" size={20} /></div><div><strong>Your pipeline reports, all in one place</strong><p>Download a JUnit-compatible XML report for any CI run. Reports include test results, failures, and timings.</p></div><div className="reports-summary-total"><b>{reportRuns.length}</b><span>available reports</span></div></div>
    <section className="panel reports-panel"><div className="panel-heading"><div><h2>Pipeline runs</h2><p>Most recent CI activity from connected repositories</p></div><div className="reports-heading-actions"><div className="search-box"><Icon name="search" size={17} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search runs..." aria-label="Search CI runs" /></div><button className="select-button" onClick={() => setToast("Showing reports from all repositories.")}>All repositories <Icon name="down" size={14} /></button></div></div><div className="table-scroll"><table><thead><tr><th>REPOSITORY</th><th>BRANCH</th><th>COMMIT</th><th>STATUS</th><th>TESTS</th><th>DATE</th><th>DURATION</th><th>XML REPORT</th></tr></thead><tbody>{filteredRuns.map((run, index) => { const repo = repositories.find((item) => item.name === run.repo)!; return <tr key={`${run.repo}-${run.sha}`}><td><span className="table-repo"><RepoAvatar repo={repo} small />{run.repo}</span></td><td><span className="branch-name"><i />{run.branch}</span></td><td><code>{run.sha}</code></td><td><StatusBadge status={run.status} /></td><td className="test-count">{run.tests}</td><td className="muted-cell">{run.date}</td><td className="muted-cell">{run.duration}</td><td><ReportDownload run={run} /></td></tr>; })}</tbody></table>{filteredRuns.length === 0 && <div className="empty-state"><span className="empty-icon"><Icon name="search" size={22} /></span><strong>No reports found</strong><p>Try a different search term.</p></div>}</div><div className="reports-table-footer"><span>Showing {filteredRuns.length} of {reportRuns.length} pipeline runs</span><span>Reports are demo data · XML downloads are generated locally</span></div></section>
    <div className="report-note"><span className="note-icon">i</span><span><strong>About these reports</strong><small>Reports use the JUnit XML format, compatible with most CI platforms and test-report viewers.</small></span><button onClick={() => setToast("JUnit XML is an open, widely supported test report format.")}>Learn more <Icon name="arrow" size={13} /></button></div>
  </>;
}

export default App;
