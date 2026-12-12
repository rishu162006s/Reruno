# Roadmap

Build in this order. Each milestone should work on its own before the next one starts, and each has a "done when" check. Tick the boxes as you go, and commit after every small step.

**Why this order:** the sandboxed rerun engine and the statistics are the novel and riskiest parts. Proving them on their own early means you never build integrations around something that does not work.

## Start here (first three days)

1. **M0:** initialize the repository and push the scaffold.
2. **M1:** build the demo target with planted flaky tests.
3. **M2:** write a standalone script that reruns one test in a hardened container and prints the failure rate.

After day three you have the core idea working and measurable, before any GitHub integration exists.

---

## M0: Repository setup

- [ ] `git init`, copy the scaffold, first commit, push to GitHub
- [ ] Decide the final project name and update README and LICENSE
- [ ] Add `main` branch protection (require pull requests and passing CI) once CI has real checks
- [ ] Use short, focused commits with clear messages (for example `feat:`, `fix:`, `docs:`)
- [ ] Create GitHub milestones M1 to M12 and one issue per checklist item you plan to do next

**Done when:** the repository is public, `docker compose up -d` starts the infrastructure, and CI is green.

## M1: Demo target with planted flaky tests

- [ ] In `demo/flaky-demo`, create a small Node project with Jest and `jest-junit`
- [ ] Write six tests with known causes: fixed-timeout timing, unawaited promise, shared state between tests, test order dependence, randomness, a concurrent counter race
- [ ] Add one stable test as a control
- [ ] Add a workflow that runs the tests and uploads the JUnit XML as an artifact
- [ ] Record the true cause of each test in a `GROUND_TRUTH.md` (used for evaluation later)

**Done when:** running the suite repeatedly fails the planted tests sometimes, never fails the control, and the XML artifact appears on each CI run.

## M2: Sandbox runner (standalone)

- [ ] Script that runs one test N times in fresh containers with the hardened settings (no network, memory and CPU caps, process limit, read-only filesystem, non-root, timeout)
- [ ] Detect and separate out-of-memory kills and timeouts from real test failures
- [ ] Limited concurrency (a few containers at a time) and cleanup of every container
- [ ] Print the failure rate for the baseline and for a low-CPU run

**Done when:** you can see a timing-based test fail more often under low CPU, and an infinite-loop test is killed by the timeout without hanging the script.

## M3: Webhook intake

- [ ] Express API with a webhook endpoint
- [ ] HMAC signature verification
- [ ] Unique delivery ID for deduplication; return 200 fast and enqueue the work
- [ ] Register a GitHub App on your demo repository and forward webhooks to localhost with smee.io
- [ ] Save real payloads as test fixtures and write tests that replay them

**Done when:** pushing to the demo repository produces a stored, deduplicated `workflow_run` event, and replaying the same payload twice creates one job.

## M4: Ingest

- [ ] JWT to installation token flow, cached in the cache Redis
- [ ] Download the JUnit artifact for a run
- [ ] Parse it and store one result per test
- [ ] Reconciliation job that polls for runs webhooks missed

**Done when:** a push to the demo repository produces test result rows in the database, and a run missed while the server was off is picked up by reconciliation.

## M5: Suspect rules and admission gate

- [ ] Suspect rules (same-commit flip, unrelated change, intermittent history, known flaky errors)
- [ ] Investigation record with a unique index
- [ ] Atomic quota reservation in Redis, per-tenant concurrency cap, priority, load shedding
- [ ] BullMQ queues: `ingest`, `investigate`, `explain`

**Done when:** a script that fires many fake suspects from several tenants never exceeds any quota, drops duplicates, and runs high-priority jobs first.

## M6: Rerun engine and verdict

- [ ] Clone the exact commit with the installation token
- [ ] Generate a Dockerfile and build with a layer cache keyed by the lockfile
- [ ] Staged reruns: baseline, then perturbations
- [ ] Exclude infrastructure failures, match the failure signature
- [ ] Verdict: flaky, not flaky, not reproduced, cannot run, with the failure rate and a Wilson interval
- [ ] Store every rerun and its log

**Done when:** on the demo repository the verdict is correct for every planted test and the control, and a killed worker's job is finished by another worker.

## M7: Cause analysis and reporting

- [ ] Evidence features from reruns (rate per condition, error type, static signals)
- [ ] Rule-based cause classifier, then a small scikit-learn model trained on planted and synthetic data
- [ ] Confirmation experiment (force the suspected condition) to label causes confirmed or suspected
- [ ] Report templates per cause with real numbers and a repro command
- [ ] GitHub issue creation that updates an existing issue instead of duplicating, plus a short PR comment

**Done when:** the demo repository gets one accurate issue per flaky test, rerunning does not create duplicates, and cause accuracy on the planted set is measured.

## M8: Dashboard

- [ ] Sign in with GitHub OAuth; show only repositories the user can access
- [ ] Repository list, flaky test list with failure rate and trend, investigation detail with the rerun results
- [ ] Live progress through server-sent events
- [ ] Cache dashboard queries briefly in Redis

**Done when:** you can follow an investigation live in the browser, and a user without access to a repository cannot see its data.

## M9: Reliability

- [ ] Retries with backoff and a failed-jobs inspection path
- [ ] Health endpoints, restart policies, graceful shutdown
- [ ] Kill a worker mid-investigation and confirm recovery
- [ ] Stop the server, push commits, restart, and confirm nothing is lost

**Done when:** both failure experiments pass and you can show them in a short recording.

## M10: LLM polish (optional layer)

- [ ] `explain(evidence)` in the analysis service with a LangChain provider chain
- [ ] Evidence builder with redaction and trimming
- [ ] Cache by evidence hash, provider-exhausted flags in Redis, rate limiting, circuit breaker
- [ ] Pydantic validation, evidence ID check, confidence cap, one retry, template fallback
- [ ] Setting that blocks free-tier providers for private repositories
- [ ] Compare models on the planted set to choose the cheapest one that is good enough

**Done when:** turning the LLM off or breaking every provider key leaves reports still posting, and the evaluation shows what the LLM adds over templates.

## M11: Observability, load test, benchmark

- [ ] Prometheus metrics and a Grafana dashboard
- [ ] Load test the webhook endpoint and the investigation pipeline
- [ ] Run the benchmark on the planted tests and on forks of real open-source projects
- [ ] Fill in the Results table in the README with measured numbers only

**Done when:** every number in the README comes from a documented run.

## M12: Deploy and polish

- [ ] Deploy to a cloud server with Docker Compose, restart policies and an uptime monitor
- [ ] Public install link for the GitHub App
- [ ] Architecture diagrams in `docs/diagrams`, a demo recording, a clear README
- [ ] Final design document covering trade-offs, failure modes and what breaks at 10x

**Done when:** a stranger can install the app on a test repository and receive a report without your laptop being on.

---

## Stretch goals

- Bandit that chooses the next perturbation from past results
- Move run history to ClickHouse
- Bring-your-own LLM key for customers
- Fine-tune a small model and compare it with the classifier
- gVisor or Firecracker isolation
- pytest support
