# Architecture

This document describes how FlakeHunter is designed: what each component does, how data flows, what is stored where, how failures are handled, and what changes at larger scale. Decisions that were weighed against alternatives are listed at the end.

## 1. Goals and non-goals

**Goals**

- Detect flaky tests from CI history and confirm them by controlled reruns.
- Run untrusted customer code safely.
- Stay correct and available when parts fail, including the LLM.
- Be cheap to run: free-tier friendly, with per-tenant limits.
- Produce measurable results (accuracy on planted and real flaky tests).

**Non-goals (for now)**

- Fixing tests automatically.
- Supporting every language. The first target is JavaScript and TypeScript projects using Jest.
- Perfect reproduction of every customer CI environment. Some flakes will come back as "not reproduced", and the report says so.

## 2. System overview

```
 Developer pushes code
          |
          v
 Customer CI (GitHub Actions) -- uploads JUnit XML artifact
          |
          v
       GitHub --- webhook (metadata only) ---> API server (Express, behind Caddy)
                                                  | verify HMAC, dedupe, enqueue, return 200
                                                  v
                                   Redis queue instance (BullMQ: ingest, investigate, explain)
                  +---------------------------+---------------------------+
                  v                           v                           v
           Ingest worker                Rerun worker               Explain worker
           download + parse             clone, build image,        calls Analysis service
           JUnit, flag suspects         N sandboxed reruns                |
                  |                           |                           v
                  v                           v                 Analysis service (Python)
        PostgreSQL: workflow runs,     Docker sandboxes         classifier, templates,
        JUnit XML, test cases
        MongoDB / ClickHouse later
                                       logs -> MinIO            LangChain (optional)
                                                                          |
                                                                          v
                                                       GitHub issue + dashboard update

 Dashboard (React) <--- REST + server-sent events ---> API server
 Redis cache instance: tokens, dedupe keys, quotas, LLM answers, dashboard queries
```

## 3. Components

| Component | Tech | Responsibility |
| --- | --- | --- |
| API server | Node, TypeScript, Express | Receives webhooks, serves dashboard API, GitHub OAuth login, live updates |
| Ingest worker | Node, BullMQ | Downloads and parses JUnit XML artifacts, stores workflow/test results in PostgreSQL |
| Rerun worker | Node, BullMQ, Docker CLI | Leases jobs in PostgreSQL, fetches the exact commit, builds/reuses local npm dependency images, and runs isolated test containers |
| Explain worker | Node, BullMQ | Takes explain jobs and calls the analysis service over HTTP |
| Analysis service | Python, FastAPI | Cause classifier, report templates, optional LLM gateway (LangChain) |
| Dashboard | React, TypeScript | Repos, flaky tests, investigation detail, trends |
| Queue Redis | Redis, no eviction | BullMQ queues and job state |
| Cache Redis | Redis, LRU eviction | Rebuildable data only |
| PostgreSQL | PostgreSQL | Current source of truth for workflow runs, JUnit XML files, summaries and test cases |
| MongoDB (later) | MongoDB | Planned tenant and investigation data store |
| ClickHouse (later) | ClickHouse | Large per-test run history and analytics |
| Object storage | MinIO or S3 | Logs and rerun output; JUnit XML is currently stored in PostgreSQL |
| Image registry | Docker registry or local cache | Built images keyed by lockfile hash |

The API server and workers are stateless. All state lives in the data stores, which is what allows them to be restarted or scaled freely.

## 4. End-to-end flow

### Phase 0: setup (once per customer)

1. The customer installs the GitHub App and picks repositories. GitHub sends an `installation` webhook; a tenant and installation record are stored.
2. The customer adds a workflow step that uploads the JUnit report as an artifact, and optionally a `.flakehunter.yml` with the test command, Node version and required services. Without it, the system detects `npm test` from `package.json`.
3. Team members sign in to the dashboard with GitHub OAuth. Repository access is checked through the GitHub API.

### Phase 1: ingest (every CI run)

1. CI finishes and GitHub sends `workflow_run` (completed). The payload carries metadata only: repository, commit SHA, run ID, conclusion, installation ID.
2. The API verifies the HMAC signature, inserts the delivery ID under a unique index (duplicates are ignored), enqueues an ingest job and returns 200.
3. The ingest worker obtains an installation token (cached in Redis), lists completed-run artifacts, scans ZIP contents for JUnit XML, parses each test case, and transactionally stores run metadata, summaries, test cases and original XML in PostgreSQL. Runs without a valid report are stored with a missing/invalid report status.

### Phase 2: detect suspects (rules first, no ML needed)

After each completed report is stored, the ingest worker evaluates up to the 20 most recent observations for each test, identified by suite, class and test name. This is a cheap deterministic pre-screen; it does not rerun tests or call a model.

- **Strong signals:** the same commit has both a pass and a failure, or a test failed on one CI attempt and passed on a later retry. Either flags the test immediately.
- **Supporting signals:** intermittent historical failure rate, repeated recent failures among passing outcomes, failure/pass observations across commits, high execution-time variance (coefficient of variation at least 0.5 over five measured observations), or distinct normalized failure signatures.
- **Balanced threshold:** absent a strong signal, the detector requires at least five non-skipped observations, mixed pass/fail outcomes, and two independent signal groups. The persisted 0–100 score is a heuristic rank, not a probability.
- **Not currently measurable:** test-order dependency and parallel-versus-sequential behavior require controlled reruns with recorded order/execution mode. These are stored as insufficient-data factors rather than inferred from JUnit XML.

Suspected test evidence is stored per workflow run in `test_suspect_detections` for a future ML consumer. A candidate is not a confirmed flaky verdict; ML ranking, controlled reruns and final confirmation remain future stages.

### Phase 3: admission gate

Before spending compute, the gate checks, in order:

1. Duplicate: unique index on tenant, repository, commit and test.
2. Quota: an atomic Redis counter reserves the baseline budget (Lua script) so concurrent workers cannot overspend.
3. Concurrency: a per-tenant cap on investigations in flight.
4. Priority: failures on the default branch and higher-risk tests rank higher, and waiting jobs age upward so nothing starves.
5. Load: if the investigate queue is deeper than a threshold, low-priority suspects are delayed or shed.

A rejected suspect is recorded with a status (for example `skipped_quota`) so the dashboard can explain what happened.

### Phase 4: reproduce

The local v1 worker uses the existing BullMQ `investigate` queue and PostgreSQL as the lease authority. It renews a per-job lease while checking out and running the test; expired leases are recovered and dispatched as a new queue attempt.

1. The worker shallow-fetches the stored commit using a short-lived GitHub App installation token, checks out the exact SHA, and verifies `HEAD`.
2. The v1 executor supports npm projects with `package-lock.json` or `npm-shrinkwrap.json`. It records every locked dependency version plus the lockfile/manifest hashes and the actual Node/npm versions.
3. A dependency image is reused by installation, package manifest/lockfile, target platform, exact Node/npm versions, and immutable base-image digest. Each source commit gets a separate test image based on that dependency image.
4. Each test attempt gets a fresh container with no network, host mounts, GitHub token, or extra Linux capabilities. The root filesystem is read-only, `/tmp` is a bounded tmpfs, and CPU, memory, swap, process count, and run time are bounded. Build/install lifecycle scripts run as a non-root user and do not receive GitHub credentials.
5. Each investigation persists a campaign: 50 unchanged baseline runs; if a test completes with an original-signature failure, up to 50 more unchanged runs; otherwise up to 80 perturbation runs. UCB1 selects among available CPU, timezone/locale, test-concurrency, supported test-order, and timer-delay arms. Test frameworks without a concurrency or shuffle control omit those arms.
6. Every attempt records its campaign stage, original-failure match, exit code, duration, bounded log tail and truncation flag, resource-kill outcome, and applied perturbation config in PostgreSQL. OOM kills, sandbox timeouts, process-limit failures, and failures that do not match the original CI signature are excluded from verdict evidence and UCB1 rewards.

This is for local end-to-end testing, not a multi-tenant production sandbox. Docker Engine access is effectively host-root access; use a dedicated machine, and revisit stronger isolation, artifact storage, and shared registry/cache design before moving workers to Azure VMs.

### Phase 5: campaign outcome (current)

- OOM kills, sandbox timeouts, process-limit failures, and failures that do not match the original CI signature are recorded but excluded from verdict counts and UCB1 rewards.
- A failed attempt is a reproduction only when normalized output contains the original JUnit failure message/details after path, line-number, and address normalization.
- A mix of matching failures and passes is **flaky**; all valid attempts matching the CI failure is **failing** with confirmed evidence.
- All valid attempts passing is **not reproduced** with suspected confidence; this does not prove that a rare flake is absent.
- When there are no valid observations (for example all attempts were killed by limits or only unrelated errors occurred), the displayed verdict is **failing · suspected** with a reason explaining that the evidence was inconclusive.
- Matching failures are grouped by normalized error and stack signature, with a representative stack trace and occurrence count.

### Phase 6: find the cause

- UCB1 distributes perturbation runs across CPU, timezone/locale, concurrency, order, and timer-delay conditions; the report compares each arm's matching-failure rate with unchanged controls.
- A cause is **confirmed** when the unchanged controls have no matching failures and the condition reproduces the original failure at least twice. A cause observed under an arm without a higher failure rate, or with only one reproduction, remains **suspected**; if no perturbation reproduces the failure, the cause is unidentified.
- Features for the classifier: failure rate per condition, error type, and simple static signals in the test (uses timers, randomness, current time, shared globals).
- Start with transparent rules; later train a small gradient boosting model on planted and real flaky tests.
- This is a deterministic evidence threshold, not a statistical significance test; confidence intervals and Fisher's exact test remain future improvements.

### Phase 7: explain and report

- A template per cause category fills in the real numbers and the usual fix. This always works with no external service.
- Optionally, an LLM rewrites or enriches the explanation (see section 9).
- The report becomes a GitHub issue. An existing open issue for the same test is updated instead of duplicated, found by a hidden marker in the issue body and by the stored issue number. A short PR comment says the failure looks flaky and unrelated to the change.
- The dashboard is updated through Redis pub/sub and server-sent events.

### Phase 8: maintenance (scheduled)

- Reconciliation: poll GitHub for recent runs and ingest any that webhooks missed.
- Nightly re-scoring and cleanup of old logs, images and expired records.

## 5. Data model

The current ingestion path uses the PostgreSQL schema in `db/schema.sql`:

| Table | Purpose and key fields | Idempotency/indexes |
| --- | --- | --- |
| `workflow_runs` | Installation/repository identity, GitHub run/attempt, workflow name, branch, commit SHA, status/conclusion, run duration, aggregate test counts, report status | Unique installation, repository, run and attempt; indexed by repository and completion time |
| `junit_reports` | Artifact identity, XML entry path, SHA-256, original XML, per-file test counts and duration | Unique workflow run, artifact and file; cascade-delete with run |
| `junit_test_cases` | Suite/class/name, pass/fail/skipped status, test duration and failure/error details | Indexed by report and status; cascade-delete with report |
| `test_suspect_detections` | Rule-based suspect score and evidence for a test in a workflow run | Unique workflow run and stable test key; cascade-delete with run |
| `rerun_campaigns` | Durable stage, budgets, source failure fingerprint, counters and final campaign outcome | One campaign per investigation packet |
| `rerun_executions` | Per-attempt environment, stage, perturbation, logs, exit, sandbox-kill and matching-failure evidence | Unique packet and attempt number |
| `rerun_failure_clusters` | Normalized original-signature failure and representative stack trace with occurrence count | Unique packet and failure signature |

`workflow_runs` and its report/test-case children are upserted in one transaction. Reprocessing an attempt replaces its prior report rows rather than duplicating counts. PostgreSQL stores the XML so the dashboard can authorize and download the exact ingested report.

The following entities describe the later multi-tenant investigation model; they are not yet PostgreSQL tables in the current repository:

Those planned collections include `tenantId` and timestamps. Indexes are listed because several provide idempotency.

| Collection | Key fields | Indexes |
| --- | --- | --- |
| `tenants` | `githubAccountId`, `plan`, quota settings | unique `githubAccountId` |
| `installations` | `installationId`, `tenantId`, `repos`, `suspendedAt` | unique `installationId` |
| `repos` | `tenantId`, `fullName`, parsed config, `defaultBranch` | unique `fullName` |
| `webhookDeliveries` | `deliveryId`, `event`, `status` | unique `deliveryId`, TTL 30 days |
| `workflowRuns` | `repoId`, `runId`, `attempt`, `headSha`, `branch`, `conclusion` | unique `repoId`, `runId`, `attempt` |
| `testResults` | `repoId`, `runId`, `testId`, `status`, `durationMs`, `failureSignature` | `repoId`, `testId`, `timestamp` |
| `investigations` | `repoId`, `commitSha`, `testId`, `status`, budget used, `verdict` | unique `tenantId`, `repoId`, `commitSha`, `testId` |
| `reruns` | `investigationId`, `perturbation`, `exitCode`, `oomKilled`, `timedOut`, `logKey` | `investigationId` |
| `reports` | `investigationId`, `source` (template or llm), `causeCategory`, `confidence`, `issueNumber`, prompt and model versions | unique `investigationId` |
| `users` | `githubUserId`, repository access cache | unique `githubUserId` |

`testId` is a stable hash of file path plus full test name. `testResults` is the table that grows fastest and is the first candidate to move to ClickHouse.

### Investigation states

`queued -> cloning -> building -> baseline -> perturbing -> analyzing -> explaining -> reported`

Terminal states: `not_reproduced`, `not_flaky`, `skipped_quota`, `cannot_run`, `failed`.

Each stage stores its result before the next starts, so a retry repeats one stage, not the whole investigation.

## 6. Queues

| Queue | Job payload | Notes |
| --- | --- | --- |
| `ingest` | delivery ID, repository, run ID, installation ID | Fast jobs, high concurrency |
| `investigate` | investigation ID | Heavy jobs, low concurrency per machine, priority set by the gate |
| `explain` | investigation ID | Light jobs, rate limited by provider |

- Payloads carry identifiers only. Workers load everything else from the data stores.
- Job IDs are deterministic hashes, so a duplicate add is ignored (a second line of defence behind the database unique index).
- Retries use exponential backoff. Jobs that exhaust retries stay in the failed set for inspection and trigger an alert.
- Separate queues give separate scaling and failure domains: a stuck rerun never delays webhook ingestion.

## 7. Caching

| What | Where | Lifetime | Source of truth |
| --- | --- | --- | --- |
| GitHub installation tokens | Cache Redis | about 1 hour, refreshed early | GitHub |
| Webhook dedupe and "recently investigated" keys | Cache Redis | minutes to hours | PostgreSQL run uniqueness / future investigation indexes |
| Quota counters and provider-exhausted flags | Cache Redis (persisted) | until the window resets | Recomputed from run records by a reconciliation job |
| LLM answers | Cache Redis | long, keyed by evidence hash plus prompt version plus model | Regenerated on demand |
| Dashboard query results | Cache Redis | 30 to 60 seconds | PostgreSQL for CI reports; future investigation store for analysis |
| Dashboard static files | CDN and browser | long, versioned file names | Build output |
| Docker image layers | Registry or local layer cache | until pruned (least recently used) | Dockerfile and lockfile |

Rule: caches hold only data that can be rebuilt. PostgreSQL is the source of truth for ingested CI runs and JUnit results; the future investigation store will own analysis data. If a cache is wiped the system slows down but loses no source data. Queue state lives on a separate Redis instance configured not to evict keys, because evicting queue data would lose jobs.

## 8. Sandboxing

Reruns execute untrusted code. A sandbox here is a normal process restricted by the kernel, not a virtual machine. Four mechanisms are combined:

| Control | Setting |
| --- | --- |
| Visibility (namespaces) | default isolated process, hostname and filesystem view |
| Resources (cgroups) | memory and CPU caps, process limit, hard timeout |
| Network | disabled while the test runs |
| Privileges | non-root user, all capabilities dropped, no new privileges, read-only root filesystem with a small tmpfs for temp files |

Additional rules:

- The build step needs the network to install dependencies and can run install scripts, so it is treated as untrusted too: resource limits, no secrets, time limit.
- The GitHub token is never mounted into a container and is removed from the git remote after fetching.
- Runs killed by the sandbox are recorded as infrastructure events, not test failures.
- Known limit: containers share the host kernel, so a kernel bug could allow escape. For stronger multi-tenant isolation, add gVisor or Firecracker microVMs. Giving a worker access to the Docker socket is effectively root on that host, so workers run on dedicated machines.

## 9. Explanation and the LLM

The product works without an LLM. Explanations are produced in layers:

1. **Template report** built from statistics and the classifier output. Always available.
2. **Optional LLM polish** through one `explain(evidence)` function in the analysis service.

### Evidence package

Sent to the model instead of the repository: the test source, the deduplicated stack trace, a table of failure rates per condition, a trimmed failing-versus-passing log diff, about 30 lines of code around the failing line, environment details, and the confidence label. Every item has an ID (for example `E1`). Secrets are redacted before anything leaves the system, and the package is trimmed to a token budget.

### Gateway behaviour

```
explain job -> cache lookup (evidence hash) -> router (skips exhausted providers)
  -> provider chain via LangChain (structured output) -> validate -> save
  on failure at any step -> next provider -> finally the template report
```

- **Provider order** is configuration, not code. Free-tier limits change often, so check each provider's own page before relying on a number.
- **Exhaustion handling:** a 402 or 429 marks the provider exhausted until its reset time in Redis, so every worker skips it. Timeouts and invalid output also move to the next provider. A circuit breaker stops calling a repeatedly failing provider for a cooldown.
- **Validation:** the answer must match a Pydantic schema, cite only evidence IDs that were actually sent, and claim confidence no higher than the statistics allow. One retry with the validation error, then the next provider, then the template.
- **Cost control:** call only for confirmed flaky tests, cache by evidence hash, trim evidence, and cap tokens per tenant per day.
- **Privacy:** the current explanation service sends the compact, redacted evidence package to the configured Hugging Face Inference Provider. This includes selected test source, stack frames, rerun logs, and environment details. Do not enable hosted explanations for repositories whose data policy disallows that transfer; use the deterministic template or a separately configured local model in that case.
- **Cost:** Hugging Face provider calls require a token and may be billed. Check the selected model/provider and account credits before enabling explanations; the service does not call the provider during CI tests.

## 10. Reliability and failure modes

| Failure | Behaviour |
| --- | --- |
| Webhook delivered twice or out of order | Unique delivery ID; no assumption about ordering |
| Webhook missed while the server is down | GitHub redelivery plus the reconciliation poll |
| Report artifact missing | Run marked "no report" and a setup warning shown on the dashboard |
| Worker dies mid-job | Lock expires, BullMQ retries, processing resumes from the stored stage |
| Test hangs or exhausts memory | Timeout and caps; the run is excluded from statistics |
| One tenant floods the queue | Per-tenant quota, concurrency cap, priority aging |
| Cache Redis wiped | Slower, but nothing lost; counters rebuilt by reconciliation |
| Queue Redis restarts | Append-only persistence restores jobs |
| LLM or analysis service down | Verdict and template report still post; explanation retried later |
| GitHub API errors or rate limits | Reporting step retries independently of the investigation; per-installation backoff |
| Test cannot be reproduced | Reported as such, with the 3/N caveat |

Operational basics: health endpoints on every service, restart policies, graceful shutdown that finishes or releases the current job, and an external uptime monitor.

## 11. Scalability and what breaks at 10x

| Area | Today | Next step |
| --- | --- | --- |
| API | Single stateless instance | Several instances behind a load balancer |
| Workers | One machine, concurrency per worker type | Scale rerun workers on queue depth across machines |
| `junit_test_cases` growth | PostgreSQL | Move high-volume analytics to ClickHouse with partitioning by tenant and time |
| Redis | One instance per role | Managed or clustered Redis, separate persistence settings |
| Image storage | Local layer cache | Shared registry so all workers reuse images |
| GitHub rate limits | Per-installation backoff | Conditional requests, webhook-first design, spread polling |
| Isolation | Hardened Docker | gVisor or Firecracker for stronger tenant isolation |
| Fairness | Quotas, caps and priority aging | Per-tenant queues with round-robin scheduling |

Open-source BullMQ serves jobs first in, first out within a priority level, so fairness comes from the admission gate rather than from the queue.

## 12. Security

- Verify the HMAC signature on every webhook before doing anything.
- Request minimum GitHub App permissions: read metadata, read contents, read actions, write issues, write pull requests.
- Keep the private key, webhook secret and API keys in a secrets manager or environment, never in the repository.
- Installation tokens are short-lived and cached only in Redis.
- Dashboard authorization: a user sees a repository only if GitHub says they can access it, checked server-side on every request.
- Redact secrets from logs before storing or sending them to any model.
- Validate all input (Zod on the API), escape output on the dashboard, and rate limit public endpoints.

## 13. Observability

- Structured JSON logs, with the investigation ID and delivery ID on every line.
- Metrics (Prometheus): webhook latency, queue depth per queue, job duration and failures, investigations by outcome, rerun counts, provider error and fallback rates, cache hit rates.
- Dashboards in Grafana and alerts on queue depth, failed jobs and error rate.
- Each report stores which source produced it (template or LLM), the model and the prompt version.

## 14. Deployment

- **Local:** `docker compose up -d` for infrastructure; apps run from source.
- **First deployment:** a single cloud server running everything with Docker Compose, restart policies, health checks and an uptime monitor. Rerun workers need Docker access and real CPU, so size the machine for them. Free hosting tiers with small memory and sleep behaviour are not suitable for workers or a local model.
- **Next step:** separate machines for API and workers, managed databases, a shared image registry.
- **CI/CD for this repository:** GitHub Actions runs checks for each app as it is added.

## 15. Evaluation

Claims in the README must come from measurements:

1. **Ground truth set:** the demo repository holds tests with known, planted causes (timing, unawaited promise, shared state, order dependence, randomness, race). Measure how often the verdict and cause category are correct.
2. **Real flaky tests:** fork open-source projects with documented flaky tests and measure how many are reproduced and how many reruns that takes, compared with blind retrying.
3. **Perturbation value:** compare failure counts with and without perturbations.
4. **Explanation quality:** score template and LLM explanations against the known causes; use the same set to pick the cheapest model that is good enough.
5. **Load:** measure webhook p99 latency and investigation throughput at increasing concurrency, and the behaviour when a worker is killed.

## 16. Decisions

| Decision | Choice | Reason |
| --- | --- | --- |
| Verdict method | Statistics from reruns | Deterministic, testable, free; an LLM cannot be trusted to decide |
| LLM role | Optional polish | Keeps the product working when providers rate-limit or fail |
| CI run and JUnit database | PostgreSQL | Relational run/report/test-case schema, transactional ingestion and direct XML downloads |
| Investigation history | PostgreSQL initially, ClickHouse later | Keep the current implementation simple and move analytics only when volume justifies it |
| Queue | BullMQ on Redis | Retries, backoff, priorities and delays built in, native to Node |
| Languages | Node for API and workers, Python for analysis | Right tool for each: async I/O and Docker control in Node, ML libraries in Python |
| Two Redis instances | Queue (no eviction) and cache (LRU) | Different eviction needs; losing queue keys loses jobs |
| First target | Jest projects | Common, async-race-prone, JUnit output available |
