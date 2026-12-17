import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";

type Tab = "Overview" | "Repositories" | "CI reports";

type GitHubUser = {
  id: number;
  login: string;
  name: string | null;
  avatarUrl: string;
  htmlUrl: string;
};

type Repository = {
  id: number;
  name: string;
  fullName: string;
  owner: string;
  private: boolean;
  htmlUrl: string;
  defaultBranch: string;
  language: string | null;
  installationId: number;
  installationAccount: string;
  installationAccountType: string;
};

type WorkflowRun = {
  id: number;
  name: string;
  branch: string;
  sha: string;
  status: string;
  conclusion: string | null;
  createdAt: string;
  updatedAt: string;
  htmlUrl: string;
  runNumber: number;
};

type Artifact = {
  id: number;
  name: string;
  sizeInBytes: number;
  expired: boolean;
  createdAt: string;
};

type ApiError = Error & { status?: number };

async function apiRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    credentials: "same-origin",
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...init?.headers,
    },
  });
  if (response.status === 204) return undefined as T;
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error ?? "The request could not be completed.") as ApiError;
    error.status = response.status;
    throw error;
  }
  return body as T;
}

function iconPath(name: string): ReactNode {
  const paths: Record<string, ReactNode> = {
    grid: <><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /></>,
    repo: <><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v17H6.5A2.5 2.5 0 0 1 4 17.5z" /><path d="M4 6h12M8 3v17" /></>,
    file: <><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6M8 13h8M8 17h8" /></>,
    search: <><circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" /></>,
    github: <><path d="M9 19c-4.3 1.4-4.3-2.5-6-3m12 6v-3.87a3.37 3.37 0 0 0-.94-2.61c3.14-.35 6.44-1.54 6.44-7A5.44 5.44 0 0 0 19 4.77 5.07 5.07 0 0 0 18.91 1S17.73.65 15 2.48a13.38 13.38 0 0 0-7 0C5.27.65 4.09 1 4.09 1A5.07 5.07 0 0 0 4 4.77a5.44 5.44 0 0 0-1.5 3.78c0 5.42 3.3 6.61 6.44 7A3.37 3.37 0 0 0 8 18.13V22" /></>,
    pulse: <><path d="M3 12h4l3-9 4 18 3-9h4" /></>,
    check: <path d="m5 12 4 4L19 6" />,
    clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
    download: <><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path d="m7 10 5 5 5-5M12 15V3" /></>,
    chevron: <path d="m9 18 6-6-6-6" />,
    down: <path d="m7 10 5 5 5-5" />,
    external: <><path d="M7 17 17 7M7 7h10v10" /></>,
    back: <><path d="m15 18-6-6 6-6" /><path d="M20 12H9" /></>,
    logout: <><path d="M10 17l5-5-5-5M15 12H3" /><path d="M12 3h7a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-7" /></>,
    refresh: <><path d="M20 7v5h-5M4 17v-5h5" /><path d="M5.6 9a7 7 0 0 1 11.6-2L20 12M4 12l2.8 5a7 7 0 0 0 11.6-2" /></>,
  };
  return paths[name] ?? paths.grid;
}

function Icon({ name, size = 18 }: { name: string; size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">{iconPath(name)}</svg>;
}

function Brand() {
  return <div className="brand"><span className="brand-mark"><Icon name="pulse" size={20} /></span><span>reruno</span></div>;
}

function Login({ appSlug, error }: { appSlug: string; error: string }) {
  const installUrl = `https://github.com/apps/${encodeURIComponent(appSlug)}/installations/new`;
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
            <div className="highlight"><span className="highlight-icon blue"><Icon name="repo" /></span><span><strong>Keep CI moving</strong><small>See your installed repositories at a glance.</small></span></div>
          </div>
        </section>
        <section className="login-card">
          <div className="login-card-top"><div className="login-card-icon"><Icon name="github" size={23} /></div><span className="demo-pill"><span /> GITHUB APP</span></div>
          <h2>Welcome to Reruno</h2>
          <p>Continue securely with GitHub. Your GitHub password is entered only on GitHub.</p>
          {error && <div className="error-banner" role="alert">{error}</div>}
          <a className="github-button" href="/api/auth/github"><Icon name="github" size={19} />Continue with GitHub<span className="button-arrow"><Icon name="external" size={16} /></span></a>
          <div className="login-divider"><span>NEW TO RERUNO?</span></div>
          <div className="install-copy">Install the Reruno GitHub App and choose which repositories it can access. GitHub will bring you back here when setup is complete.</div>
          <a className="demo-link" href={installUrl}>Install Reruno on GitHub <Icon name="external" size={15} /></a>
          <div className="login-privacy"><span className="privacy-lock">⌑</span> OAuth tokens stay on the Reruno server.</div>
        </section>
      </div>
      <footer className="login-footer"><span>© 2025 Reruno</span><span>Make every test count.</span><span className="footer-status"><i /> GitHub sign-in</span></footer>
      <div className="login-decoration decoration-one" /><div className="login-decoration decoration-two" />
    </main>
  );
}

function RepoAvatar({ repo, small = false }: { repo: Repository; small?: boolean }) {
  const colors = ["violet", "blue", "orange", "green"];
  const color = colors[repo.id % colors.length];
  return <span className={`repo-avatar ${color} ${small ? "small" : ""}`}>{repo.name.slice(0, 1).toUpperCase()}</span>;
}

function StatusBadge({ run }: { run: WorkflowRun }) {
  const rawLabel = run.status === "completed" ? run.conclusion ?? "Completed" : run.status;
  const label = rawLabel.replace(/_/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
  const normalized = label.toLowerCase().replace(/\s+/g, "-");
  return <span className={`status-badge ${normalized}`}><i />{label}</span>;
}

function formatRelativeTime(date: string): string {
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(date).getTime()) / 1000));
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} hr ago`;
  return `${Math.floor(seconds / 86400)} days ago`;
}

function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getInstallUrl(repo: Repository): string {
  if (repo.installationAccountType === "Organization") {
    return `https://github.com/organizations/${encodeURIComponent(repo.installationAccount)}/settings/installations/${repo.installationId}`;
  }
  return `https://github.com/settings/installations/${repo.installationId}`;
}

function App() {
  const [user, setUser] = useState<GitHubUser | null>(null);
  const [appSlug, setAppSlug] = useState("reruno");
  const [authLoading, setAuthLoading] = useState(true);
  const [authError, setAuthError] = useState("");
  const [tab, setTab] = useState<Tab>("Overview");
  const [repositories, setRepositories] = useState<Repository[]>([]);
  const [repositoriesLoading, setRepositoriesLoading] = useState(false);
  const [repositoriesError, setRepositoriesError] = useState("");
  const [search, setSearch] = useState("");
  const [selectedRepo, setSelectedRepo] = useState<Repository | null>(null);
  const [reportRepository, setReportRepository] = useState("");
  const [workflowRuns, setWorkflowRuns] = useState<Record<string, WorkflowRun[]>>({});
  const [workflowLoading, setWorkflowLoading] = useState<Record<string, boolean>>({});
  const [workflowErrors, setWorkflowErrors] = useState<Record<string, string>>({});
  const [artifacts, setArtifacts] = useState<Record<string, Artifact[]>>({});
  const [artifactLoading, setArtifactLoading] = useState<Record<string, boolean>>({});
  const [artifactErrors, setArtifactErrors] = useState<Record<string, string>>({});
  const [expandedRuns, setExpandedRuns] = useState<Record<string, boolean>>({});
  const [toast, setToast] = useState("");

  const refreshRepositories = useCallback(async () => {
    setRepositoriesLoading(true);
    setRepositoriesError("");
    try {
      const result = await apiRequest<{ repositories: Repository[] }>("/api/repositories");
      setRepositories(result.repositories);
      setReportRepository((current) => current || result.repositories[0]?.fullName || "");
    } catch (error) {
      const apiError = error as ApiError;
      if (apiError.status === 401) {
        setAuthError("Your GitHub session expired. Please sign in again.");
        setUser(null);
      } else {
        setRepositoriesError(apiError.message);
      }
    } finally {
      setRepositoriesLoading(false);
    }
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const authErrorCode = params.get("authError");
    if (authErrorCode) {
      setAuthError(authErrorCode === "github_authorization_cancelled"
        ? "GitHub sign-in was cancelled."
        : authErrorCode === "invalid_oauth_state"
          ? "Sign-in could not be verified. Please try again."
          : "GitHub sign-in could not be completed. Please try again.");
      window.history.replaceState({}, "", window.location.pathname);
    }
    let active = true;
    apiRequest<{ authenticated: boolean; user: GitHubUser | null; appSlug: string }>("/api/auth/status")
      .then(async (status) => {
        if (!active) return;
        setAppSlug(status.appSlug || "reruno");
        setUser(status.authenticated ? status.user : null);
        if (status.authenticated) await refreshRepositories();
      })
      .catch((error: Error) => {
        if (active) setAuthError(error.message);
      })
      .finally(() => {
        if (active) setAuthLoading(false);
      });
    return () => { active = false; };
  }, [refreshRepositories]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(""), 2600);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const loadRuns = useCallback(async (repo: Repository, force = false) => {
    if (!force && (workflowRuns[repo.fullName] || workflowLoading[repo.fullName])) return;
    setWorkflowLoading((current) => ({ ...current, [repo.fullName]: true }));
    setWorkflowErrors((current) => ({ ...current, [repo.fullName]: "" }));
    try {
      const result = await apiRequest<{ runs: WorkflowRun[] }>(`/api/repositories/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/actions`);
      setWorkflowRuns((current) => ({ ...current, [repo.fullName]: result.runs }));
    } catch (error) {
      const apiError = error as ApiError;
      if (apiError.status === 401) {
        setAuthError("Your GitHub session expired. Please sign in again.");
        setUser(null);
      }
      setWorkflowErrors((current) => ({ ...current, [repo.fullName]: apiError.message }));
    } finally {
      setWorkflowLoading((current) => ({ ...current, [repo.fullName]: false }));
    }
  }, [workflowLoading, workflowRuns]);

  useEffect(() => {
    if (tab === "Repositories" && selectedRepo) void loadRuns(selectedRepo);
  }, [tab, selectedRepo, loadRuns]);

  useEffect(() => {
    if (tab === "CI reports" && reportRepository) {
      const repo = repositories.find((item) => item.fullName === reportRepository);
      if (repo) void loadRuns(repo);
    }
  }, [tab, reportRepository, repositories, loadRuns]);

  const filteredRepositories = useMemo(
    () => repositories.filter((repo) => repo.fullName.toLowerCase().includes(search.toLowerCase())),
    [repositories, search],
  );

  const signOut = async () => {
    try {
      await apiRequest<void>("/api/auth/logout", { method: "POST" });
      setUser(null);
      setRepositories([]);
      setWorkflowRuns({});
    } catch (error) {
      setToast((error as Error).message);
    }
  };

  const loadArtifacts = async (repo: Repository, run: WorkflowRun) => {
    const key = `${repo.fullName}:${run.id}`;
    if (artifacts[key]) {
      setExpandedRuns((current) => ({ ...current, [key]: !current[key] }));
      return;
    }
    setExpandedRuns((current) => ({ ...current, [key]: true }));
    setArtifactLoading((current) => ({ ...current, [key]: true }));
    setArtifactErrors((current) => ({ ...current, [key]: "" }));
    try {
      const result = await apiRequest<{ artifacts: Artifact[] }>(`/api/repositories/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/runs/${run.id}/artifacts`);
      setArtifacts((current) => ({ ...current, [key]: result.artifacts }));
    } catch (error) {
      const apiError = error as ApiError;
      if (apiError.status === 401) {
        setAuthError("Your GitHub session expired. Please sign in again.");
        setUser(null);
      }
      setArtifactErrors((current) => ({ ...current, [key]: apiError.message }));
    } finally {
      setArtifactLoading((current) => ({ ...current, [key]: false }));
    }
  };

  const downloadArtifact = (repo: Repository, run: WorkflowRun, artifact: Artifact) => {
    const url = `/api/repositories/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/runs/${run.id}/artifacts/${artifact.id}/download`;
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.click();
  };

  if (authLoading) {
    return <main className="loading-screen"><Brand /><span className="loading-spinner" />Connecting securely to GitHub…</main>;
  }
  if (!user) return <Login appSlug={appSlug} error={authError} />;

  const displayName = user.name || user.login;
  const activeRuns = selectedRepo ? workflowRuns[selectedRepo.fullName] ?? [] : [];
  const selectedReportRepo = repositories.find((repo) => repo.fullName === reportRepository) ?? null;

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="sidebar-brand"><Brand /></div>
        <div className="workspace-label">WORKSPACE</div>
        <div className="workspace-switch"><img className="workspace-avatar github-avatar" src={user.avatarUrl} alt="" /><span><strong>{user.login}</strong><small>GitHub account</small></span><Icon name="down" size={15} /></div>
        <div className="nav-label">MENU</div>
        <nav className="side-nav" aria-label="Main navigation">
          {(["Overview", "Repositories", "CI reports"] as Tab[]).map((item) => <button key={item} className={`nav-item ${tab === item ? "active" : ""}`} onClick={() => { setTab(item); setSelectedRepo(null); }}><Icon name={item === "Overview" ? "grid" : item === "Repositories" ? "repo" : "file"} /><span>{item}</span>{item === "Repositories" && <span className="nav-count">{repositories.length}</span>}</button>)}
        </nav>
        <div className="sidebar-spacer" />
        <div className="quota-card"><div className="quota-title"><span>Investigation quota</span><span className="quota-icon"><Icon name="pulse" size={15} /></span></div><div className="quota-numbers"><strong>—</strong><span>available after analysis setup</span></div><div className="quota-track"><span style={{ width: "0%" }} /></div><small>Usage tracking is not configured yet.</small></div>
        <div className="sidebar-bottom"><a className="help-link" href="https://github.com/rishu162006s/Reruno/issues" target="_blank" rel="noreferrer">? <span>Help & support</span><Icon name="external" size={13} /></a><button className="profile-button" onClick={() => void signOut()}><img className="profile-avatar github-avatar" src={user.avatarUrl} alt="" /><span><strong>{user.login}</strong><small>Sign out</small></span><Icon name="logout" size={17} /></button></div>
      </aside>

      <main className="main-area">
        <header className="topbar"><div className="breadcrumb"><span>{user.login}</span><Icon name="chevron" size={14} /><strong>{selectedRepo?.name ?? tab}</strong></div><div className="topbar-actions"><span className="topbar-demo live-status"><i /> Live GitHub data</span><button className="icon-button notification-button" aria-label="Refresh repositories" onClick={() => void refreshRepositories()}><Icon name="refresh" size={17} /></button><img className="topbar-avatar github-avatar" src={user.avatarUrl} alt={`${user.login} avatar`} /></div></header>
        <div className="page-content">
          {tab === "Overview" && <Overview user={user} appSlug={appSlug} repositories={repositories} loading={repositoriesLoading} error={repositoriesError} refresh={refreshRepositories} setToast={setToast} setTab={setTab} />}
          {tab === "Repositories" && <RepositoriesPage repos={filteredRepositories} selectedRepo={selectedRepo} onSelect={setSelectedRepo} search={search} setSearch={setSearch} runs={activeRuns} runsLoading={Boolean(selectedRepo && workflowLoading[selectedRepo.fullName])} runsError={selectedRepo ? workflowErrors[selectedRepo.fullName] : ""} reloadRuns={() => selectedRepo && void loadRuns(selectedRepo, true)} artifacts={artifacts} artifactLoading={artifactLoading} artifactErrors={artifactErrors} expandedRuns={expandedRuns} onLoadArtifacts={loadArtifacts} onDownload={downloadArtifact} repositoriesError={repositoriesError} loading={repositoriesLoading} setToast={setToast} />}
          {tab === "CI reports" && <ReportsPage repos={repositories} selectedRepo={selectedReportRepo} onSelect={(repo) => setReportRepository(repo.fullName)} runs={selectedReportRepo ? workflowRuns[selectedReportRepo.fullName] ?? [] : []} runsLoading={Boolean(selectedReportRepo && workflowLoading[selectedReportRepo.fullName])} runsError={selectedReportRepo ? workflowErrors[selectedReportRepo.fullName] : ""} artifacts={artifacts} artifactLoading={artifactLoading} artifactErrors={artifactErrors} expandedRuns={expandedRuns} onLoadArtifacts={loadArtifacts} onDownload={downloadArtifact} setToast={setToast} />}
        </div>
      </main>
      {toast && <div className="toast"><span className="toast-check"><Icon name="check" size={14} /></span>{toast}</div>}
    </div>
  );
}

function Overview({ user, appSlug, repositories, loading, error, refresh, setToast, setTab }: { user: GitHubUser; appSlug: string; repositories: Repository[]; loading: boolean; error: string; refresh: () => Promise<void>; setToast: (message: string) => void; setTab: (tab: Tab) => void }) {
  const installUrl = `https://github.com/apps/${encodeURIComponent(appSlug)}/installations/new`;
  return <>
    <div className="page-heading"><div><div className="date-line">GITHUB WORKSPACE <span className="heading-dot" /> LIVE INSTALLATION</div><h1>Welcome, <span>{user.name || user.login}</span></h1><p>Repositories selected for the Reruno GitHub App.</p></div><div className="heading-actions"><button className="outline-button" onClick={() => void refresh()}><Icon name="refresh" size={15} /> Refresh</button>{repositories.length ? <a className="primary-button" href="https://github.com/settings/installations" target="_blank" rel="noreferrer"><Icon name="github" size={16} /> Manage installations</a> : <a className="primary-button" href={installUrl}><Icon name="github" size={16} /> Install Reruno</a>}</div></div>
    <div className="metrics-grid live-metrics">
      <LiveMetric title="Connected repositories" value={loading ? "…" : String(repositories.length)} note="From your GitHub App installations" icon="repo" tone="violet" />
      <LiveMetric title="Flaky tests detected" value="—" note="Available when CI analysis is connected" icon="pulse" tone="mint" />
      <LiveMetric title="Tests fixed" value="—" note="Available when CI analysis is connected" icon="check" tone="blue" />
      <LiveMetric title="Investigation quota" value="—" note="Quota tracking is not configured yet" icon="clock" tone="violet" />
    </div>
    <div className="content-grid">
      <section className="panel activity-panel live-setup-panel"><div className="panel-heading"><div><h2>Live integration status</h2><p>GitHub connection and analysis readiness</p></div><span className="status-badge passed"><i /> Connected</span></div>
        <div className="integration-step"><span className="step-check"><Icon name="check" size={14} /></span><span><strong>GitHub OAuth</strong><small>Signed in as @{user.login}</small></span><span className="step-status">Connected</span></div>
        <div className="integration-step"><span className="step-check"><Icon name="check" size={14} /></span><span><strong>GitHub App installation</strong><small>{repositories.length} selected repositories available</small></span><span className="step-status">Connected</span></div>
        <div className="integration-step pending"><span className="step-pending">3</span><span><strong>Flaky-test analysis</strong><small>Webhook ingestion and analysis workers are not connected yet.</small></span><span className="step-pending-label">Next step</span></div>
      </section>
      <section className="panel repo-panel"><div className="panel-heading"><div><h2>Installed repositories</h2><p>{repositories.length} available to Reruno</p></div><button className="text-button" onClick={() => setTab("Repositories")}>View all <Icon name="external" size={14} /></button></div>
        {loading ? <LoadingInline label="Loading your installations…" /> : error ? <ErrorInline message={error} /> : repositories.length ? <div className="repo-list">{repositories.slice(0, 5).map((repo) => <button className="repo-row" key={repo.id} onClick={() => { setTab("Repositories"); setToast(`Opened ${repo.fullName}`); }}><RepoAvatar repo={repo} /><span className="repo-row-info"><strong>{repo.fullName}</strong><small><span className="language-dot" />{repo.language || "Language not detected"} · {repo.private ? "Private" : "Public"}</small></span><Icon name="chevron" size={16} /></button>)}</div> : <EmptyState title="No repositories installed" message="Install Reruno on GitHub and select repositories to see them here." />}
        <a className="connect-repo-button" href="https://github.com/settings/installations" target="_blank" rel="noreferrer">Manage repository selection on GitHub <Icon name="external" size={13} /></a>
      </section>
    </div>
    <section className="panel recent-panel readiness-panel"><div className="panel-heading"><div><h2>What happens next?</h2><p>GitHub data is live; flake detection becomes available after CI ingestion is configured.</p></div><span className="readiness-icon"><Icon name="pulse" /></span></div><div className="readiness-content"><span>1</span><p>Add the Reruno CI workflow and JUnit XML artifact upload to repositories you selected.</p><span>2</span><p>Connect the webhook and analysis workers to populate flaky-test results, history, and quota usage.</p><button className="text-button" onClick={() => setToast("See ARCHITECTURE.md for the planned webhook and worker integration.")}>View architecture <Icon name="external" size={13} /></button></div></section>
  </>;
}

function LiveMetric({ title, value, note, icon, tone }: { title: string; value: string; note: string; icon: string; tone: string }) {
  return <div className="metric-card"><div className="metric-card-head"><span>{title}</span><span className={`metric-icon ${tone}-tone`}><Icon name={icon} size={17} /></span></div><div className="metric-value">{value}</div><div className="live-metric-note">{note}</div></div>;
}

function RepositoriesPage({ repos, selectedRepo, onSelect, search, setSearch, runs, runsLoading, runsError, reloadRuns, artifacts, artifactLoading, artifactErrors, expandedRuns, onLoadArtifacts, onDownload, repositoriesError, loading, setToast }: {
  repos: Repository[]; selectedRepo: Repository | null; onSelect: (repo: Repository | null) => void; search: string; setSearch: (value: string) => void; runs: WorkflowRun[]; runsLoading: boolean; runsError: string; reloadRuns: () => void; artifacts: Record<string, Artifact[]>; artifactLoading: Record<string, boolean>; artifactErrors: Record<string, string>; expandedRuns: Record<string, boolean>; onLoadArtifacts: (repo: Repository, run: WorkflowRun) => void; onDownload: (repo: Repository, run: WorkflowRun, artifact: Artifact) => void; repositoriesError: string; loading: boolean; setToast: (message: string) => void;
}) {
  if (selectedRepo) {
    return <div className="repo-detail-page">
      <button className="back-button" onClick={() => onSelect(null)}><Icon name="back" size={15} /> <span>All repositories</span></button>
      <div className="repo-detail-heading"><div className="repo-detail-identity"><RepoAvatar repo={selectedRepo} /><div><div className="repo-owner">{selectedRepo.owner} /</div><h1>{selectedRepo.name}</h1><p>{selectedRepo.private ? "Private" : "Public"} repository · {selectedRepo.language || "Language not detected"}</p></div></div><a className="outline-button" href={selectedRepo.htmlUrl} target="_blank" rel="noreferrer"><Icon name="github" size={16} /> View on GitHub <Icon name="external" size={14} /></a></div>
      <div className="repo-detail-stats"><div><span>Flaky tests detected</span><strong>—</strong><small>CI analysis is not connected</small></div><div><span>Tests fixed</span><strong>—</strong><small>CI analysis is not connected</small></div><div><span>Default branch</span><strong className="branch-value">{selectedRepo.defaultBranch || "—"}</strong><small>From GitHub repository settings</small></div><div><span>GitHub App</span><strong className="branch-value"><i /> Installed</strong><small>Installation {selectedRepo.installationId}</small></div></div>
      <section className="panel repo-tests-panel"><div className="panel-heading"><div><h2>Recent GitHub Actions runs</h2><p>Live workflow runs from this repository</p></div><button className="outline-button compact" onClick={reloadRuns}><Icon name="refresh" size={15} /> Refresh runs</button></div>
        {runsLoading ? <LoadingInline label="Loading GitHub Actions runs…" /> : runsError ? <ErrorInline message={runsError} /> : <WorkflowTable repo={selectedRepo} runs={runs} artifacts={artifacts} artifactLoading={artifactLoading} artifactErrors={artifactErrors} expandedRuns={expandedRuns} onLoadArtifacts={onLoadArtifacts} onDownload={onDownload} />}
      </section>
      <div className="success-callout"><span className="success-callout-icon"><Icon name="check" size={17} /></span><span><strong>Flaky-test statistics are not connected yet</strong><small>Runs and JUnit reports will appear here after the Reruno ingestion worker is configured.</small></span></div>
      <div className="repository-settings-link"><a href={getInstallUrl(selectedRepo)} target="_blank" rel="noreferrer">Change selected repositories on GitHub <Icon name="external" size={13} /></a><button onClick={() => setToast("Repository access is managed from your GitHub App installation settings.")}>About access</button></div>
      {loading && <LoadingInline label="Refreshing installed repositories…" />}
      {repositoriesError && <ErrorInline message={repositoriesError} />}
    </div>;
  }

  return <>
    <div className="page-heading"><div><div className="date-line">WORKSPACE <span className="heading-dot" /> GITHUB APP INSTALLATION</div><h1>Your repositories</h1><p>These are the repositories selected for the Reruno GitHub App.</p></div><a className="primary-button" href="https://github.com/settings/installations" target="_blank" rel="noreferrer"><Icon name="github" size={16} /> Manage selection</a></div>
    <div className="repo-page-toolbar"><div className="search-box"><Icon name="search" size={17} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search repositories..." aria-label="Search repositories" /></div><span className="repo-total">{repos.length} repositories installed</span></div>
    {loading ? <div className="panel"><LoadingInline label="Loading selected repositories from GitHub…" /></div> : repositoriesError ? <div className="panel"><ErrorInline message={repositoriesError} /></div> : repos.length ? <div className="repository-grid">{repos.map((repo) => <button className="repository-card" key={repo.id} onClick={() => onSelect(repo)}><div className="repository-card-head"><RepoAvatar repo={repo} /><span className="repo-private"><span />{repo.private ? "Private" : "Public"} <Icon name="chevron" size={15} /></span></div><h2>{repo.owner} / <strong>{repo.name}</strong></h2><p>{repo.language || "Language not detected"} · Default branch: {repo.defaultBranch || "—"}</p><div className="repository-meta"><span><i className="language-dot" />{repo.installationAccount}</span><span><Icon name="check" size={14} /> App installed</span></div><div className="repository-card-stats"><span><b>—</b> flaky</span><span><b>—</b> fixed</span><span><b>Live</b> GitHub</span></div><div className="repository-card-footer"><span className="card-health"><i /> Connected</span><span>View Actions runs <Icon name="external" size={14} /></span></div></button>)}</div> : <EmptyState title={search ? "No repositories found" : "No repositories installed"} message={search ? "Try another repository name." : "Install Reruno from GitHub and select repositories to get started."} />}
  </>;
}

function WorkflowTable({ repo, runs, artifacts, artifactLoading, artifactErrors, expandedRuns, onLoadArtifacts, onDownload }: {
  repo: Repository; runs: WorkflowRun[]; artifacts: Record<string, Artifact[]>; artifactLoading: Record<string, boolean>; artifactErrors: Record<string, string>; expandedRuns: Record<string, boolean>; onLoadArtifacts: (repo: Repository, run: WorkflowRun) => void; onDownload: (repo: Repository, run: WorkflowRun, artifact: Artifact) => void;
}) {
  if (runs.length === 0) return <EmptyState title="No workflow runs found" message="This repository has no GitHub Actions runs available to the Reruno app." />;
  return <div className="table-scroll"><table className="live-runs-table"><thead><tr><th>WORKFLOW</th><th>BRANCH</th><th>COMMIT</th><th>STATUS</th><th>LAST RUN</th><th>REPORT ARTIFACTS</th></tr></thead><tbody>{runs.map((run) => {
    const key = `${repo.fullName}:${run.id}`;
    return <tr key={run.id}><td><a className="workflow-link" href={run.htmlUrl} target="_blank" rel="noreferrer">{run.name || `Run #${run.runNumber}`} <Icon name="external" size={12} /></a></td><td>{run.branch || "—"}</td><td><code>{run.sha.slice(0, 7)}</code></td><td><StatusBadge run={run} /></td><td className="muted-cell">{formatRelativeTime(run.updatedAt || run.createdAt)}</td><td><button className="text-button artifact-toggle" onClick={() => onLoadArtifacts(repo, run)}>{artifactLoading[key] ? "Loading…" : expandedRuns[key] ? "Hide artifacts" : "View artifacts"}</button>{expandedRuns[key] && <div className="artifact-list">{artifactErrors[key] ? <span className="artifact-error">{artifactErrors[key]}</span> : artifactLoading[key] ? <span>Checking workflow artifacts…</span> : artifacts[key]?.length ? artifacts[key].map((artifact) => <div className="artifact-item" key={artifact.id}><span><strong>{artifact.name}</strong><small>{artifact.expired ? "Expired" : formatSize(artifact.sizeInBytes)} · ZIP archive</small></span><button className="icon-button download-button" disabled={artifact.expired} aria-label={`Download ${artifact.name}`} onClick={() => onDownload(repo, run, artifact)}><Icon name="download" size={15} /></button></div>) : <span>No artifacts were uploaded for this run.</span>}</div>}</td></tr>;
  })}</tbody></table></div>;
}

function ReportsPage({ repos, selectedRepo, onSelect, runs, runsLoading, runsError, artifacts, artifactLoading, artifactErrors, expandedRuns, onLoadArtifacts, onDownload, setToast }: {
  repos: Repository[]; selectedRepo: Repository | null; onSelect: (repo: Repository) => void; runs: WorkflowRun[]; runsLoading: boolean; runsError: string; artifacts: Record<string, Artifact[]>; artifactLoading: Record<string, boolean>; artifactErrors: Record<string, string>; expandedRuns: Record<string, boolean>; onLoadArtifacts: (repo: Repository, run: WorkflowRun) => void; onDownload: (repo: Repository, run: WorkflowRun, artifact: Artifact) => void; setToast: (message: string) => void;
}) {
  return <>
    <div className="page-heading"><div><div className="date-line">GITHUB ACTIONS <span className="heading-dot" /> WORKFLOW ARTIFACTS</div><h1>CI reports</h1><p>Browse live workflow runs and download artifacts uploaded by your CI.</p></div><button className="outline-button" onClick={() => setToast("Reruno downloads artifacts directly from the selected GitHub workflow.")}><Icon name="file" size={16} /> About reports</button></div>
    <div className="reports-summary"><div className="reports-summary-icon"><Icon name="file" size={20} /></div><div><strong>Reports from your GitHub Actions runs</strong><p>View each run’s uploaded artifacts. JUnit XML is available when your workflow uploads it; downloads are provided as GitHub ZIP artifacts.</p></div><div className="reports-summary-total"><b>{runs.length}</b><span>recent runs</span></div></div>
    {!repos.length ? <section className="panel"><EmptyState title="No repositories installed" message="Install Reruno and select repositories to view their workflow reports." /></section> : <>
      <div className="repo-page-toolbar"><label className="report-repo-picker"><span>Repository</span><select aria-label="Select repository" value={selectedRepo?.fullName ?? ""} onChange={(event) => { const repo = repos.find((item) => item.fullName === event.target.value); if (repo) onSelect(repo); }}>{repos.map((repo) => <option key={repo.id} value={repo.fullName}>{repo.fullName}</option>)}</select></label><span className="repo-total">Latest 20 runs</span></div>
      <section className="panel reports-panel"><div className="panel-heading"><div><h2>{selectedRepo?.fullName ?? "Pipeline runs"}</h2><p>Click “View artifacts” to find downloadable JUnit XML reports.</p></div>{selectedRepo && <a className="text-button" href={`${selectedRepo.htmlUrl}/actions`} target="_blank" rel="noreferrer">Open Actions <Icon name="external" size={14} /></a>}</div>
        {runsLoading ? <LoadingInline label="Loading live workflow runs…" /> : runsError ? <ErrorInline message={runsError} /> : selectedRepo ? <WorkflowTable repo={selectedRepo} runs={runs} artifacts={artifacts} artifactLoading={artifactLoading} artifactErrors={artifactErrors} expandedRuns={expandedRuns} onLoadArtifacts={onLoadArtifacts} onDownload={onDownload} /> : null}
        <div className="reports-table-footer"><span>{runs.length} recent workflow runs</span><span>Only repositories selected in your GitHub App installation are shown.</span></div>
      </section>
    </>}
    <div className="report-note"><span className="note-icon">i</span><span><strong>JUnit XML uploads are required for test reports</strong><small>Reruno can display and analyze CI results once your workflow uploads a JUnit XML artifact and the ingestion worker is configured.</small></span><button onClick={() => setToast("Check the project README and architecture guide for the planned ingestion setup.")}>Setup info <Icon name="external" size={13} /></button></div>
  </>;
}

function LoadingInline({ label }: { label: string }) {
  return <div className="inline-state"><span className="loading-spinner small-spinner" />{label}</div>;
}

function ErrorInline({ message }: { message: string }) {
  return <div className="inline-error" role="alert"><strong>Could not load GitHub data</strong><span>{message}</span></div>;
}

function EmptyState({ title, message }: { title: string; message: string }) {
  return <div className="empty-state"><span className="empty-icon"><Icon name="repo" size={22} /></span><strong>{title}</strong><p>{message}</p></div>;
}

export default App;
