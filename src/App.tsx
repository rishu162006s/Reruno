import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { io } from "socket.io-client";

type Tab = "Overview" | "Repositories" | "CI reports" | "Investigations";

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

type InstallationQuota = {
  installationId: number;
  account: string;
  accountType: string;
  capacity: number;
  availableTokens: number;
  waitingJobs: number;
  nextRefillAt: string | null;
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

type JunitReport = {
  id: string;
  artifactName: string;
  fileName: string;
  testsTotal: number;
  testsPassed: number;
  testsFailed: number;
  testsSkipped: number;
  testsErrors: number;
  durationMs: number | null;
  failedTestNames: string[];
};

type SuspectedTest = {
  testKey: string;
  suiteName: string | null;
  className: string | null;
  testName: string;
  score: number;
  observationCount: number;
  evidence: {
    signals: Array<{ code: string; factors?: string[] }>;
  };
};

type StoredWorkflowRun = {
  runId: string;
  workflowName: string | null;
  runNumber: number | null;
  runAttempt: number;
  branch: string | null;
  commitSha: string;
  status: string;
  conclusion: string;
  runUrl: string | null;
  startedAt: string | null;
  completedAt: string | null;
  durationMs: string | null;
  testsTotal: number | null;
  testsPassed: number | null;
  testsFailed: number | null;
  testsSkipped: number | null;
  testsErrors: number | null;
  testsDurationMs: string | null;
  reportStatus: "available" | "missing" | "invalid";
  reports: JunitReport[];
  suspectedTests?: SuspectedTest[];
};

type FailureCluster = {
  signatureHash: string;
  type: string | null;
  message: string;
  stackTrace: string;
  occurrences: number;
};

type InvestigationReport = {
  packetId: string;
  stage: string;
  outcome: "flaky" | "failing" | "not_reproduced" | null;
  outcomeReason: string | null;
  confidence: "confirmed" | "suspected" | null;
  suspectedCause: string | null;
  confirmedCause: string | null;
  diagnosisEvidence: Record<string, unknown> | null;
  baselineAttempts: number;
  baselineFailures: number;
  extendedBaselineAttempts: number;
  extendedBaselineFailures: number;
  perturbationAttempts: number;
  validRuns: number;
  passedRuns: number;
  reproducedRuns: number;
  resourceLimitedRuns: number;
  runId: string;
  commitSha: string;
  workflowName: string | null;
  runUrl: string | null;
  testName: string;
  createdAt: string;
  updatedAt: string;
  failureClusters: FailureCluster[];
};

type ExplanationResult = {
  causeCategory: string;
  explanation: string;
  evidenceCited: string[];
  suggestedFix: string;
  confidence: "confirmed" | "suspected";
};

type ExplanationResponse = {
  explanation: ExplanationResult;
  source: "gemini" | "template" | "cache";
  warning?: string;
  evidenceHash: string;
  tokenEstimate?: number;
};

type InvestigationIssueStatus = {
  status: "created" | "existing" | "in_progress" | "failed";
  message: string;
  issueHash?: string;
  issueNumber?: number;
  issueUrl?: string;
  packetId: string;
  repositoryFullName: string;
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

function StatusBadge({ run }: { run: Pick<WorkflowRun, "status" | "conclusion"> }) {
  const rawLabel = run.status === "completed" ? run.conclusion ?? "Completed" : run.status;
  const label = rawLabel.replace(/_/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
  const normalized = label.toLowerCase().replace(/\s+/g, "-");
  return <span className={`status-badge ${normalized}`}><i />{label}</span>;
}

function formatRelativeTime(date: string | null): string {
  if (!date || !Number.isFinite(Date.parse(date))) return "time unavailable";
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(date).getTime()) / 1000));
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} hr ago`;
  return `${Math.floor(seconds / 86400)} days ago`;
}

function formatDuration(value: string | number | null): string {
  const milliseconds = Number(value);
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return "—";
  if (milliseconds < 60_000) return `${(milliseconds / 1000).toFixed(1)}s`;
  return `${Math.floor(milliseconds / 60_000)}m ${Math.round((milliseconds % 60_000) / 1000)}s`;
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
  const [quotas, setQuotas] = useState<InstallationQuota[]>([]);
  const [quotasLoading, setQuotasLoading] = useState(false);
  const [quotasError, setQuotasError] = useState("");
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
  const [storedReports, setStoredReports] = useState<Record<string, StoredWorkflowRun[]>>({});
  const [storedReportsLoading, setStoredReportsLoading] = useState<Record<string, boolean>>({});
  const [storedReportsErrors, setStoredReportsErrors] = useState<Record<string, string>>({});
  const [investigations, setInvestigations] = useState<Record<string, InvestigationReport[]>>({});
  const [investigationsLoading, setInvestigationsLoading] = useState<Record<string, boolean>>({});
  const [investigationsErrors, setInvestigationsErrors] = useState<Record<string, string>>({});
  const [explanations, setExplanations] = useState<Record<string, ExplanationResponse>>({});
  const [explanationLoading, setExplanationLoading] = useState<Record<string, boolean>>({});
  const [explanationErrors, setExplanationErrors] = useState<Record<string, string>>({});
  const [issueStatuses, setIssueStatuses] = useState<Record<string, InvestigationIssueStatus>>({});
  const [issueLoading, setIssueLoading] = useState<Record<string, boolean>>({});
  const [issueErrors, setIssueErrors] = useState<Record<string, string>>({});
  const [toast, setToast] = useState("");

  const refreshQuotas = useCallback(async () => {
    setQuotasLoading(true);
    setQuotasError("");
    try {
      const result = await apiRequest<{ quotas: InstallationQuota[] }>("/api/quotas");
      setQuotas(result.quotas);
    } catch (error) {
      const apiError = error as ApiError;
      setQuotasError(apiError.message);
      if (apiError.status === 401) {
        setAuthError("Your GitHub session expired. Please sign in again.");
        setUser(null);
        setQuotas([]);
      }
    } finally {
      setQuotasLoading(false);
    }
  }, []);

  const refreshRepositories = useCallback(async () => {
    setRepositoriesLoading(true);
    setRepositoriesError("");
    try {
      const result = await apiRequest<{ repositories: Repository[] }>("/api/repositories");
      setRepositories(result.repositories);
      setReportRepository((current) => current || result.repositories[0]?.fullName || "");
      void refreshQuotas();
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
  }, [refreshQuotas]);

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

  useEffect(() => {
    if (!user) return;
    const timer = window.setInterval(() => void refreshQuotas(), 30_000);
    return () => window.clearInterval(timer);
  }, [user, refreshQuotas]);

  useEffect(() => {
    if (!user) return;
    const socket = io({ path: "/socket.io", withCredentials: true });
    socket.on("investigation:issue-status", (event: InvestigationIssueStatus) => {
      setIssueStatuses((current) => ({ ...current, [event.packetId]: event }));
      setIssueErrors((current) => ({ ...current, [event.packetId]: "" }));
      setToast(event.message);
    });
    return () => { socket.disconnect(); };
  }, [user]);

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

  const loadStoredReports = useCallback(async (repo: Repository, force = false) => {
    if (!force && (storedReports[repo.fullName] || storedReportsLoading[repo.fullName])) return;
    setStoredReportsLoading((current) => ({ ...current, [repo.fullName]: true }));
    setStoredReportsErrors((current) => ({ ...current, [repo.fullName]: "" }));
    try {
      const result = await apiRequest<{ runs: StoredWorkflowRun[] }>(
        `/api/repositories/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/ci-reports`,
      );
      setStoredReports((current) => ({ ...current, [repo.fullName]: result.runs }));
    } catch (error) {
      const apiError = error as ApiError;
      if (apiError.status === 401) {
        setAuthError("Your GitHub session expired. Please sign in again.");
        setUser(null);
      }
      setStoredReportsErrors((current) => ({ ...current, [repo.fullName]: apiError.message }));
    } finally {
      setStoredReportsLoading((current) => ({ ...current, [repo.fullName]: false }));
    }
  }, [storedReports, storedReportsLoading]);

  const loadInvestigations = useCallback(async (repo: Repository, force = false) => {
    if (!force && (investigations[repo.fullName] || investigationsLoading[repo.fullName])) return;
    setInvestigationsLoading((current) => ({ ...current, [repo.fullName]: true }));
    setInvestigationsErrors((current) => ({ ...current, [repo.fullName]: "" }));
    try {
      const result = await apiRequest<{ reports: InvestigationReport[] }>(
        `/api/repositories/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/investigations`,
      );
      setInvestigations((current) => ({ ...current, [repo.fullName]: result.reports }));
    } catch (error) {
      const apiError = error as ApiError;
      if (apiError.status === 401) {
        setAuthError("Your GitHub session expired. Please sign in again.");
        setUser(null);
      }
      setInvestigationsErrors((current) => ({ ...current, [repo.fullName]: apiError.message }));
    } finally {
      setInvestigationsLoading((current) => ({ ...current, [repo.fullName]: false }));
    }
  }, [investigations, investigationsLoading]);

  const loadExplanation = useCallback(async (repo: Repository, packetId: string) => {
    setExplanationLoading((current) => ({ ...current, [packetId]: true }));
    setExplanationErrors((current) => ({ ...current, [packetId]: "" }));
    try {
      const result = await apiRequest<ExplanationResponse>(
        `/api/repositories/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/investigations/${encodeURIComponent(packetId)}/explanation`,
        { method: "POST", body: "{}" },
      );
      setExplanations((current) => ({ ...current, [packetId]: result }));
    } catch (error) {
      const apiError = error as ApiError;
      if (apiError.status === 401) {
        setAuthError("Your GitHub session expired. Please sign in again.");
        setUser(null);
      }
      setExplanationErrors((current) => ({ ...current, [packetId]: apiError.message }));
    } finally {
      setExplanationLoading((current) => ({ ...current, [packetId]: false }));
    }
  }, []);

  const createInvestigationIssue = useCallback(async (packetId: string) => {
    const [owner, repo] = reportRepository.split("/");
    if (!owner || !repo) return;
    setIssueLoading((current) => ({ ...current, [packetId]: true }));
    setIssueErrors((current) => ({ ...current, [packetId]: "" }));
    try {
      const result = await apiRequest<InvestigationIssueStatus>(
        `/api/repositories/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/investigations/${encodeURIComponent(packetId)}/issue`,
        { method: "POST", body: "{}" },
      );
      setIssueStatuses((current) => ({ ...current, [packetId]: result }));
      setIssueErrors((current) => ({ ...current, [packetId]: "" }));
      if (result.status === "failed") setIssueErrors((current) => ({ ...current, [packetId]: result.message }));
      else setToast(result.message);
    } catch (error) {
      const apiError = error as ApiError;
      if (apiError.status === 401) {
        setAuthError("Your GitHub session expired. Please sign in again.");
        setUser(null);
      }
      setIssueErrors((current) => ({ ...current, [packetId]: apiError.message }));
    } finally {
      setIssueLoading((current) => ({ ...current, [packetId]: false }));
    }
  }, [reportRepository]);

  useEffect(() => {
    if (tab === "CI reports" && reportRepository) {
      const repo = repositories.find((item) => item.fullName === reportRepository);
      if (repo) void loadStoredReports(repo);
    }
  }, [tab, reportRepository, repositories, loadStoredReports]);

  useEffect(() => {
    if (tab === "Investigations" && reportRepository) {
      const repo = repositories.find((item) => item.fullName === reportRepository);
      if (repo) void loadInvestigations(repo);
    }
  }, [tab, reportRepository, repositories, loadInvestigations]);

  const filteredRepositories = useMemo(
    () => repositories.filter((repo) => repo.fullName.toLowerCase().includes(search.toLowerCase())),
    [repositories, search],
  );

  const signOut = async () => {
    try {
      await apiRequest<void>("/api/auth/logout", { method: "POST" });
      setUser(null);
      setRepositories([]);
      setQuotas([]);
      setQuotasError("");
      setWorkflowRuns({});
      setStoredReports({});
      setInvestigations({});
      setExplanations({});
      setIssueStatuses({});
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

  const downloadJunitReport = (repo: Repository, run: StoredWorkflowRun, report: JunitReport) => {
    const url = `/api/repositories/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/ci-reports/${run.runId}/${report.id}/download`;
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
  const visibleQuota = quotas.find((quota) => quota.installationId === selectedRepo?.installationId) ?? quotas[0];
  const availableQuotaTotal = quotas.reduce((total, quota) => total + quota.availableTokens, 0);
  const quotaCapacityTotal = quotas.reduce((total, quota) => total + quota.capacity, 0);

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="sidebar-brand"><Brand /></div>
        <div className="workspace-label">WORKSPACE</div>
        <div className="workspace-switch"><img className="workspace-avatar github-avatar" src={user.avatarUrl} alt="" /><span><strong>{user.login}</strong><small>GitHub account</small></span><Icon name="down" size={15} /></div>
        <div className="nav-label">MENU</div>
        <nav className="side-nav" aria-label="Main navigation">
          {(["Overview", "Repositories", "CI reports", "Investigations"] as Tab[]).map((item) => <button key={item} className={`nav-item ${tab === item ? "active" : ""}`} onClick={() => { setTab(item); setSelectedRepo(null); }}><Icon name={item === "Overview" ? "grid" : item === "Repositories" ? "repo" : item === "Investigations" ? "pulse" : "file"} /><span>{item}</span>{item === "Repositories" && <span className="nav-count">{repositories.length}</span>}</button>)}
        </nav>
        <div className="sidebar-spacer" />
        <div className="quota-card"><div className="quota-title"><span>Investigation quota</span><span className="quota-icon"><Icon name="pulse" size={15} /></span></div><div className="quota-numbers"><strong>{visibleQuota ? `${visibleQuota.availableTokens}/${visibleQuota.capacity}` : quotasLoading ? "…" : "—"}</strong><span>{visibleQuota?.account || "tokens available"}</span></div><div className="quota-track"><span style={{ width: `${visibleQuota ? visibleQuota.availableTokens / visibleQuota.capacity * 100 : 0}%` }} /></div><small>{visibleQuota ? visibleQuota.waitingJobs ? `${visibleQuota.waitingJobs} job${visibleQuota.waitingJobs === 1 ? "" : "s"} waiting for quota` : visibleQuota.nextRefillAt ? `Next token ${new Date(visibleQuota.nextRefillAt).toLocaleString()}` : "Bucket is full" : quotasError || "Quota status unavailable."}</small></div>
        <div className="sidebar-bottom"><a className="help-link" href="https://github.com/rishu162006s/Reruno/issues" target="_blank" rel="noreferrer">? <span>Help & support</span><Icon name="external" size={13} /></a><button className="profile-button" onClick={() => void signOut()}><img className="profile-avatar github-avatar" src={user.avatarUrl} alt="" /><span><strong>{user.login}</strong><small>Sign out</small></span><Icon name="logout" size={17} /></button></div>
      </aside>

      <main className="main-area">
        <header className="topbar"><div className="breadcrumb"><span>{user.login}</span><Icon name="chevron" size={14} /><strong>{selectedRepo?.name ?? tab}</strong></div><div className="topbar-actions"><span className="topbar-demo live-status"><i /> Live GitHub data</span><button className="icon-button notification-button" aria-label="Refresh repositories" onClick={() => void refreshRepositories()}><Icon name="refresh" size={17} /></button><img className="topbar-avatar github-avatar" src={user.avatarUrl} alt={`${user.login} avatar`} /></div></header>
        <div className="page-content">
          {tab === "Overview" && <Overview user={user} appSlug={appSlug} repositories={repositories} loading={repositoriesLoading} error={repositoriesError} refresh={refreshRepositories} setToast={setToast} setTab={setTab} quotas={quotas} quotasLoading={quotasLoading} quotasError={quotasError} availableQuotaTotal={availableQuotaTotal} quotaCapacityTotal={quotaCapacityTotal} />}
          {tab === "Repositories" && <RepositoriesPage repos={filteredRepositories} selectedRepo={selectedRepo} onSelect={setSelectedRepo} search={search} setSearch={setSearch} runs={activeRuns} runsLoading={Boolean(selectedRepo && workflowLoading[selectedRepo.fullName])} runsError={selectedRepo ? workflowErrors[selectedRepo.fullName] : ""} reloadRuns={() => selectedRepo && void loadRuns(selectedRepo, true)} artifacts={artifacts} artifactLoading={artifactLoading} artifactErrors={artifactErrors} expandedRuns={expandedRuns} onLoadArtifacts={loadArtifacts} onDownload={downloadArtifact} repositoriesError={repositoriesError} loading={repositoriesLoading} setToast={setToast} />}
          {tab === "CI reports" && <ReportsPage repos={repositories} selectedRepo={selectedReportRepo} onSelect={(repo) => setReportRepository(repo.fullName)} runs={selectedReportRepo ? storedReports[selectedReportRepo.fullName] ?? [] : []} runsLoading={Boolean(selectedReportRepo && storedReportsLoading[selectedReportRepo.fullName])} runsError={selectedReportRepo ? storedReportsErrors[selectedReportRepo.fullName] : ""} onRefresh={() => selectedReportRepo && void loadStoredReports(selectedReportRepo, true)} onDownload={downloadJunitReport} setToast={setToast} />}
          {tab === "Investigations" && <InvestigationsPage repos={repositories} selectedRepo={selectedReportRepo} onSelect={(repo) => setReportRepository(repo.fullName)} reports={selectedReportRepo ? investigations[selectedReportRepo.fullName] ?? [] : []} loading={Boolean(selectedReportRepo && investigationsLoading[selectedReportRepo.fullName])} error={selectedReportRepo ? investigationsErrors[selectedReportRepo.fullName] : ""} onRefresh={() => selectedReportRepo && void loadInvestigations(selectedReportRepo, true)} explanations={explanations} explanationLoading={explanationLoading} explanationErrors={explanationErrors} onExplain={(packetId) => selectedReportRepo && void loadExplanation(selectedReportRepo, packetId)} issueStatuses={issueStatuses} issueLoading={issueLoading} issueErrors={issueErrors} onCreateIssue={(packetId) => void createInvestigationIssue(packetId)} />}
        </div>
      </main>
      {toast && <div className="toast"><span className="toast-check"><Icon name="check" size={14} /></span>{toast}</div>}
    </div>
  );
}

function Overview({ user, appSlug, repositories, loading, error, refresh, setToast, setTab, quotas, quotasLoading, quotasError, availableQuotaTotal, quotaCapacityTotal }: { user: GitHubUser; appSlug: string; repositories: Repository[]; loading: boolean; error: string; refresh: () => Promise<void>; setToast: (message: string) => void; setTab: (tab: Tab) => void; quotas: InstallationQuota[]; quotasLoading: boolean; quotasError: string; availableQuotaTotal: number; quotaCapacityTotal: number }) {
  const installUrl = `https://github.com/apps/${encodeURIComponent(appSlug)}/installations/new`;
  return <>
    <div className="page-heading"><div><div className="date-line">GITHUB WORKSPACE <span className="heading-dot" /> LIVE INSTALLATION</div><h1>Welcome, <span>{user.name || user.login}</span></h1><p>Repositories selected for the Reruno GitHub App.</p></div><div className="heading-actions"><button className="outline-button" onClick={() => void refresh()}><Icon name="refresh" size={15} /> Refresh</button>{repositories.length ? <a className="primary-button" href="https://github.com/settings/installations" target="_blank" rel="noreferrer"><Icon name="github" size={16} /> Manage installations</a> : <a className="primary-button" href={installUrl}><Icon name="github" size={16} /> Install Reruno</a>}</div></div>
    <div className="metrics-grid live-metrics">
      <LiveMetric title="Connected repositories" value={loading ? "…" : String(repositories.length)} note="From your GitHub App installations" icon="repo" tone="violet" />
      <LiveMetric title="Rule-based suspects" value="—" note="Candidate evidence appears in CI reports" icon="pulse" tone="mint" />
      <LiveMetric title="Tests fixed" value="—" note="Available when CI analysis is connected" icon="check" tone="blue" />
      <LiveMetric title="Quota tokens available" value={quotasLoading ? "…" : String(availableQuotaTotal)} note={`${quotaCapacityTotal} total across separate buckets`} icon="clock" tone="violet" />
    </div>
    <div className="content-grid">
      <section className="panel activity-panel live-setup-panel"><div className="panel-heading"><div><h2>Live integration status</h2><p>GitHub connection and analysis readiness</p></div><span className="status-badge passed"><i /> Connected</span></div>
        <div className="integration-step"><span className="step-check"><Icon name="check" size={14} /></span><span><strong>GitHub OAuth</strong><small>Signed in as @{user.login}</small></span><span className="step-status">Connected</span></div>
        <div className="integration-step"><span className="step-check"><Icon name="check" size={14} /></span><span><strong>GitHub App installation</strong><small>{repositories.length} selected repositories available</small></span><span className="step-status">Connected</span></div>
        <div className="integration-step pending"><span className="step-pending">3</span><span><strong>Suspect pre-screen</strong><small>Rule-based screening is active; model ranking and reruns are future stages.</small></span><span className="step-pending-label">Active</span></div>
      </section>
      <section className="panel repo-panel"><div className="panel-heading"><div><h2>Installed repositories</h2><p>{repositories.length} available to Reruno</p></div><button className="text-button" onClick={() => setTab("Repositories")}>View all <Icon name="external" size={14} /></button></div>
        {loading ? <LoadingInline label="Loading your installations…" /> : error ? <ErrorInline message={error} /> : repositories.length ? <div className="repo-list">{repositories.slice(0, 5).map((repo) => <button className="repo-row" key={repo.id} onClick={() => { setTab("Repositories"); setToast(`Opened ${repo.fullName}`); }}><RepoAvatar repo={repo} /><span className="repo-row-info"><strong>{repo.fullName}</strong><small><span className="language-dot" />{repo.language || "Language not detected"} · {repo.private ? "Private" : "Public"}</small></span><Icon name="chevron" size={16} /></button>)}</div> : <EmptyState title="No repositories installed" message="Install Reruno on GitHub and select repositories to see them here." />}
        <a className="connect-repo-button" href="https://github.com/settings/installations" target="_blank" rel="noreferrer">Manage repository selection on GitHub <Icon name="external" size={13} /></a>
      </section>
    </div>
    <section className="panel organization-quotas"><div className="panel-heading"><div><h2>Organization investigation quotas</h2><p>50 tokens per GitHub installation; one token refills every two hours</p></div><span className="status-badge">{quotas.reduce((total, quota) => total + quota.waitingJobs, 0)} waiting</span></div>
      {quotasLoading && !quotas.length ? <p className="quota-message">Loading installation quotas…</p>
        : quotasError ? <p className="quota-message error">{quotasError}</p>
          : quotas.length ? <div className="organization-quota-list">{quotas.map((quota) => <article className="organization-quota" key={quota.installationId}><div className="organization-quota-heading"><strong>{quota.account || `Installation ${quota.installationId}`}</strong><span>{quota.accountType || "GitHub installation"}</span></div><div className="organization-quota-balance"><strong>{quota.availableTokens}</strong><span>of {quota.capacity} tokens available</span></div><div className="quota-track"><span style={{ width: `${quota.availableTokens / quota.capacity * 100}%` }} /></div><p>{quota.waitingJobs ? `${quota.waitingJobs} investigation${quota.waitingJobs === 1 ? "" : "s"} waiting for quota.` : quota.nextRefillAt ? `Next refill: ${new Date(quota.nextRefillAt).toLocaleString()}` : "All quota tokens are available."}</p></article>)}</div>
            : <p className="quota-message">Install the Reruno GitHub App to see organization quotas.</p>}
    </section>
    <section className="panel recent-panel readiness-panel"><div className="panel-heading"><div><h2>What happens next?</h2><p>Rule-based suspect evidence is active; model ranking and reruns are next.</p></div><span className="readiness-icon"><Icon name="pulse" /></span></div><div className="readiness-content"><span>1</span><p>Configure selected repositories to upload JUnit XML artifacts from each test workflow.</p><span>2</span><p>Add model ranking and controlled reruns on top of the stored suspect evidence.</p><button className="text-button" onClick={() => setToast("See ARCHITECTURE.md for the analysis and rerun design.")}>View architecture <Icon name="external" size={13} /></button></div></section>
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
      <div className="repo-detail-stats"><div><span>Rule-based suspects</span><strong>—</strong><small>Evidence appears in CI reports</small></div><div><span>Tests fixed</span><strong>—</strong><small>Rerun workflow is not implemented</small></div><div><span>Default branch</span><strong className="branch-value">{selectedRepo.defaultBranch || "—"}</strong><small>From GitHub repository settings</small></div><div><span>GitHub App</span><strong className="branch-value"><i /> Installed</strong><small>Installation {selectedRepo.installationId}</small></div></div>
      <section className="panel repo-tests-panel"><div className="panel-heading"><div><h2>Recent GitHub Actions runs</h2><p>Live workflow runs from this repository</p></div><button className="outline-button compact" onClick={reloadRuns}><Icon name="refresh" size={15} /> Refresh runs</button></div>
        {runsLoading ? <LoadingInline label="Loading GitHub Actions runs…" /> : runsError ? <ErrorInline message={runsError} /> : <WorkflowTable repo={selectedRepo} runs={runs} artifacts={artifacts} artifactLoading={artifactLoading} artifactErrors={artifactErrors} expandedRuns={expandedRuns} onLoadArtifacts={onLoadArtifacts} onDownload={onDownload} />}
      </section>
      <div className="success-callout"><span className="success-callout-icon"><Icon name="check" size={17} /></span><span><strong>JUnit ingestion and suspect pre-screen are active</strong><small>Open CI reports to view stored test summaries, heuristic candidate evidence, and original XML. Candidates are not confirmed flaky verdicts.</small></span></div>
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

function ReportsPage({ repos, selectedRepo, onSelect, runs, runsLoading, runsError, onRefresh, onDownload, setToast }: {
  repos: Repository[]; selectedRepo: Repository | null; onSelect: (repo: Repository) => void; runs: StoredWorkflowRun[]; runsLoading: boolean; runsError: string; onRefresh: () => void; onDownload: (repo: Repository, run: StoredWorkflowRun, report: JunitReport) => void; setToast: (message: string) => void;
}) {
  const reportCount = runs.reduce((total, run) => total + run.reports.length, 0);
  const suspectedCount = runs.reduce((total, run) => total + (run.suspectedTests?.length ?? 0), 0);
  return <>
    <div className="page-heading"><div><div className="date-line">POSTGRESQL <span className="heading-dot" /> JUNIT XML</div><h1>CI reports</h1><p>Review parsed test results and download the original XML report.</p></div><button className="outline-button" onClick={() => setToast("Reports are stored after a completed workflow uploads a valid JUnit XML artifact.")}><Icon name="file" size={16} /> About reports</button></div>
    <div className="reports-summary"><div className="reports-summary-icon"><Icon name="file" size={20} /></div><div><strong>Processed workflow test reports</strong><p>Run metadata, test outcomes, and original JUnit XML are stored in PostgreSQL.</p></div><div className="reports-summary-total"><b>{suspectedCount}</b><span>suspect detections</span></div><div className="reports-summary-total"><b>{reportCount}</b><span>JUnit XML files</span></div></div>
    {!repos.length ? <section className="panel"><EmptyState title="No repositories installed" message="Install Reruno and select repositories to view their workflow reports." /></section> : <>
      <div className="repo-page-toolbar"><label className="report-repo-picker"><span>Repository</span><select aria-label="Select repository" value={selectedRepo?.fullName ?? ""} onChange={(event) => { const repo = repos.find((item) => item.fullName === event.target.value); if (repo) onSelect(repo); }}>{repos.map((repo) => <option key={repo.id} value={repo.fullName}>{repo.fullName}</option>)}</select></label><span className="repo-total">Latest 20 processed runs</span></div>
      <section className="panel reports-panel"><div className="panel-heading"><div><h2>{selectedRepo?.fullName ?? "Pipeline runs"}</h2><p>JUnit results parsed from uploaded workflow artifacts.</p></div><div className="reports-heading-actions">{selectedRepo && <button className="outline-button compact" onClick={onRefresh}><Icon name="refresh" size={14} /> Refresh</button>}{selectedRepo && <a className="text-button" href={`${selectedRepo.htmlUrl}/actions`} target="_blank" rel="noreferrer">Open Actions <Icon name="external" size={14} /></a>}</div></div>
        {runsLoading ? <LoadingInline label="Loading stored CI reports…" /> : runsError ? <ErrorInline message={runsError} /> : selectedRepo && runs.length ? <div className="junit-run-list">{runs.map((run) => (
          <article className="junit-run-card" key={`${run.runId}:${run.runAttempt}`}>
            <div className="junit-run-heading">
              <div><a className="workflow-link" href={run.runUrl ?? `${selectedRepo.htmlUrl}/actions/runs/${run.runId}`} target="_blank" rel="noreferrer">{run.workflowName || `Run #${run.runNumber ?? run.runId}`} <Icon name="external" size={12} /></a><div className="junit-run-meta"><span>{run.branch || "unknown branch"}</span><code>{run.commitSha.slice(0, 7)}</code><span>{formatRelativeTime(run.completedAt ?? run.startedAt)}</span></div></div>
              <StatusBadge run={run} />
            </div>
            <div className="junit-run-stats">
              <span><strong>{run.testsTotal ?? "—"}</strong><small>Tests</small></span>
              <span><strong>{run.testsPassed ?? "—"}</strong><small>Passed</small></span>
              <span className="failed"><strong>{run.testsFailed ?? "—"}</strong><small>Failed</small></span>
              <span><strong>{run.testsSkipped ?? "—"}</strong><small>Skipped</small></span>
              <span><strong>{formatDuration(run.durationMs)}</strong><small>Workflow duration</small></span>
            </div>
            {(run.suspectedTests?.length ?? 0) > 0 && <section className="suspect-findings" aria-label="Rule-based flaky test suspects">
              <div className="suspect-findings-heading"><strong>Possible flaky-test candidates</strong><small>Cheap pre-screen only; not an ML or confirmed flaky verdict.</small></div>
              {run.suspectedTests?.map((suspect) => <div className="suspect-finding" key={suspect.testKey}>
                <span><strong>{suspect.testName}</strong><small>{suspect.evidence.signals.flatMap((signal) => signal.factors ?? [signal.code]).map((factor) => factor.replace(/_/g, " ")).join(" · ")} · {suspect.observationCount} observations</small></span>
                <b>{suspect.score}/100</b>
              </div>)}
              <small className="suspect-limits">Test-order and parallel/sequential effects need controlled reruns and are not scored yet.</small>
            </section>}
            {run.reports.length ? <div className="junit-report-files">{run.reports.map((report) => <div className="junit-report-file" key={report.id}><span><strong>{report.fileName}</strong><small>{report.testsTotal} tests · {report.testsPassed} passed · {report.testsFailed} failed · {report.testsSkipped} skipped</small>{report.failedTestNames.length > 0 && <details className="junit-failures"><summary>Failed tests ({report.testsFailed})</summary><ul>{report.failedTestNames.map((name, index) => <li key={`${name}:${index}`}>{name}</li>)}</ul>{report.testsFailed > report.failedTestNames.length && <small>Showing the first {report.failedTestNames.length} failed tests.</small>}</details>}</span><button className="outline-button compact" onClick={() => onDownload(selectedRepo, run, report)}><Icon name="download" size={14} /> Download XML</button></div>)}</div> : <div className="junit-report-empty">{run.reportStatus === "invalid" ? "XML artifacts were found, but none contained a valid JUnit report." : "No JUnit XML report was uploaded for this workflow run."}</div>}
          </article>
        ))}</div> : selectedRepo ? <EmptyState title="No processed workflow runs yet" message="Completed runs appear here after the Reruno worker processes their artifacts." /> : null}
        <div className="reports-table-footer"><span>{runs.length} processed workflow runs · {reportCount} XML files</span><span>Access is checked against your GitHub App installations.</span></div>
      </section>
    </>}
    <div className="report-note"><span className="note-icon">i</span><span><strong>Your workflow must upload JUnit XML</strong><small>GitHub does not generate JUnit reports automatically. Configure a test reporter and upload its XML file as a workflow artifact.</small></span><button onClick={() => setToast("See the README for a sample GitHub Actions JUnit artifact workflow.")}>Setup info <Icon name="external" size={13} /></button></div>
  </>;
}

function InvestigationsPage({
  repos,
  selectedRepo,
  onSelect,
  reports,
  loading,
  error,
  onRefresh,
  explanations,
  explanationLoading,
  explanationErrors,
  onExplain,
  issueStatuses,
  issueLoading,
  issueErrors,
  onCreateIssue,
}: {
  repos: Repository[];
  selectedRepo: Repository | null;
  onSelect: (repo: Repository) => void;
  reports: InvestigationReport[];
  loading: boolean;
  error: string;
  onRefresh: () => void;
  explanations: Record<string, ExplanationResponse>;
  explanationLoading: Record<string, boolean>;
  explanationErrors: Record<string, string>;
  onExplain: (packetId: string) => void;
  issueStatuses: Record<string, InvestigationIssueStatus>;
  issueLoading: Record<string, boolean>;
  issueErrors: Record<string, string>;
  onCreateIssue: (packetId: string) => void;
}) {
  const confirmedCount = reports.filter((report) => report.confidence === "confirmed").length;
  const flakyCount = reports.filter((report) => report.outcome === "flaky").length;
  const needsReviewCount = reports.filter((report) =>
    report.outcome === "failing" && report.confidence === "suspected").length;
  return <>
    <div className="page-heading"><div><div className="date-line">CONTROLLED RERUNS <span className="heading-dot" /> FAILURE EVIDENCE</div><h1>Investigation results</h1><p>Verdicts use only passes and failures matching the original CI signature.</p></div><button className="outline-button" disabled={!selectedRepo} onClick={onRefresh}><Icon name="refresh" size={15} /> Refresh</button></div>
    <div className="reports-summary investigation-summary">
      <div className="reports-summary-icon"><Icon name="pulse" size={20} /></div>
      <div><strong>Repository rerun campaigns</strong><p>Resource-limited and unrelated failures are excluded from verdict evidence.</p></div>
      <div className="reports-summary-total"><b>{flakyCount}</b><span>confirmed flaky</span></div>
      <div className="reports-summary-total"><b>{needsReviewCount}</b><span>failing · suspected</span></div>
      <div className="reports-summary-total"><b>{confirmedCount}</b><span>confirmed results</span></div>
    </div>
    {!repos.length ? <section className="panel"><EmptyState title="No repositories installed" message="Install Reruno and select repositories to view their investigation results." /></section> : <>
      <div className="repo-page-toolbar">
        <label className="report-repo-picker"><span>Repository</span><select aria-label="Select repository" value={selectedRepo?.fullName ?? ""} onChange={(event) => { const repo = repos.find((item) => item.fullName === event.target.value); if (repo) onSelect(repo); }}>{repos.map((repo) => <option key={repo.id} value={repo.fullName}>{repo.fullName}</option>)}</select></label>
        <span className="repo-total">{reports.length} campaigns · latest 50</span>
      </div>
      <section className="panel investigation-panel">
        <div className="panel-heading"><div><h2>{selectedRepo?.fullName ?? "Investigation campaigns"}</h2><p>Failure clusters and controlled-perturbation evidence</p></div>{selectedRepo && <a className="text-button" href={`${selectedRepo.htmlUrl}/actions`} target="_blank" rel="noreferrer">Open Actions <Icon name="external" size={14} /></a>}</div>
        {loading ? <LoadingInline label="Loading rerun investigation results…" /> : error ? <ErrorInline message={error} /> : reports.length ? <div className="investigation-list">{reports.map((report) => {
          const outcomeLabel = report.outcome === "not_reproduced"
            ? "Not reproduced"
            : report.outcome ? report.outcome.replace(/_/g, " ") : "In progress";
          const confidenceLabel = report.confidence ? `${report.confidence} evidence` : `Stage: ${report.stage.replace(/_/g, " ")}`;
          const armRuns = report.diagnosisEvidence?.armRuns;
          const armReproducedRuns = report.diagnosisEvidence?.armReproducedRuns;
          return <article className="investigation-card" key={report.packetId}>
            <div className="investigation-card-heading">
              <div><h3>{report.testName}</h3><div className="junit-run-meta"><span>{report.workflowName || `Run #${report.runId}`}</span><code>{report.commitSha.slice(0, 7)}</code><span>{formatRelativeTime(report.updatedAt || report.createdAt)}</span></div></div>
              <span className={`status-badge ${report.outcome ?? "investigating"}`}><i />{outcomeLabel}{report.confidence === "suspected" ? " · suspected" : ""}</span>
            </div>
            <div className="investigation-stats">
              <span><strong>{report.validRuns}</strong><small>Valid runs</small></span>
              <span><strong>{report.passedRuns}</strong><small>Passed</small></span>
              <span className="failed"><strong>{report.reproducedRuns}</strong><small>Matching failures</small></span>
              <span><strong>{report.resourceLimitedRuns}</strong><small>Limit kills excluded</small></span>
            </div>
            <p className="investigation-reason"><strong>{confidenceLabel}</strong> · {report.outcomeReason?.replace(/_/g, " ") || "Campaign is still collecting evidence."}</p>
            {(report.confirmedCause || report.suspectedCause) && <div className={`cause-result ${report.confirmedCause ? "confirmed" : ""}`}>
              <Icon name={report.confirmedCause ? "check" : "pulse"} size={15} />
              <span><strong>{report.confirmedCause ? "Confirmed cause" : "Suspected cause"}</strong><small>{report.confirmedCause || report.suspectedCause}</small></span>
              {typeof armRuns === "number" && <small className="cause-evidence">{String(armReproducedRuns)}/{armRuns} matching failures under perturbation</small>}
            </div>}
            {report.failureClusters.length > 0 && <section className="failure-clusters" aria-label="Matching failure clusters">
              <h4>Matching failure clusters</h4>
              {report.failureClusters.map((cluster) => <details className="failure-cluster" key={cluster.signatureHash}>
                <summary><span><strong>{cluster.type || "Test failure"}: {cluster.message}</strong><small>{cluster.occurrences} matching occurrence{cluster.occurrences === 1 ? "" : "s"}</small></span><Icon name="chevron" size={14} /></summary>
                {cluster.stackTrace ? <pre>{cluster.stackTrace}</pre> : <p>No stack trace was included in the captured test output.</p>}
              </details>)}
            </section>}
            {report.confidence && <div className="explanation-actions">
              <button
                className="outline-button"
                disabled={Boolean(explanationLoading[report.packetId])}
                onClick={() => onExplain(report.packetId)}
              >
                {explanationLoading[report.packetId] ? "Generating explanation…" : "Explain evidence"}
              </button>
              {explanationErrors[report.packetId] && <span className="explanation-error">{explanationErrors[report.packetId]}</span>}
            </div>}
            {explanations[report.packetId] && <section className="investigation-explanation" aria-label="Failure explanation">
              <div className="investigation-explanation-heading">
                <strong>Cause explanation</strong>
                <span>{explanations[report.packetId].explanation.confidence} · {explanations[report.packetId].source.replace(/_/g, " ")}</span>
              </div>
              <p>{explanations[report.packetId].explanation.explanation}</p>
              <p><strong>Suggested fix:</strong> {explanations[report.packetId].explanation.suggestedFix}</p>
              <small>Evidence: {explanations[report.packetId].explanation.evidenceCited.join(", ")}</small>
              {explanations[report.packetId].warning && <small className="explanation-warning">{explanations[report.packetId].warning}</small>}
              {report.outcome === "flaky" && explanations[report.packetId].source !== "template" && <div className="issue-actions">
                <button className="outline-button" disabled={Boolean(issueLoading[report.packetId]) || issueStatuses[report.packetId]?.status === "created"} onClick={() => onCreateIssue(report.packetId)}>
                  {issueLoading[report.packetId] ? "Creating issue…" : issueStatuses[report.packetId]?.status === "created" ? `Issue #${issueStatuses[report.packetId].issueNumber} created` : issueStatuses[report.packetId]?.status === "existing" ? "Matching issue found" : "Create GitHub issue"}
                </button>
                {issueStatuses[report.packetId]?.issueUrl && <a className="text-button" href={issueStatuses[report.packetId].issueUrl} target="_blank" rel="noreferrer">Open issue <Icon name="external" size={13} /></a>}
                {(issueErrors[report.packetId] || issueStatuses[report.packetId]?.message) && <small role="status">{issueErrors[report.packetId] || issueStatuses[report.packetId]?.message}</small>}
              </div>}
            </section>}
            {report.runUrl && <a className="investigation-run-link" href={report.runUrl} target="_blank" rel="noreferrer">View original workflow run <Icon name="external" size={12} /></a>}
          </article>;
        })}</div> : <EmptyState title="No rerun campaigns yet" message="Campaign results appear here after an investigation job is admitted and rerun." />}
      </section>
    </>}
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
