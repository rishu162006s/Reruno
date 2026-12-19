# Reruno Project Guide

This guide describes the implementation in this repository, how the pieces work together, how to run and test it, and which configuration values it needs. It lists secret **names and purposes only**. It intentionally does not contain credentials, tokens, private keys, or `.env` values.

## What Reruno does

Reruno is a GitHub App and dashboard for finding and investigating flaky tests in GitHub Actions. It ingests workflow runs and JUnit artifacts, identifies suspect tests, ranks them with a classifier, reruns selected tests under controlled conditions, and shows the evidence and outcome in a dashboard. For a flaky investigation, the user can request a short evidence-based explanation and explicitly create a deduplicated GitHub issue.

The LLM is not used to decide whether a test is flaky. The rerun results and campaign analysis determine that outcome. The LLM only writes an explanation and suggested fix from the evidence package.

## Implemented components

| Component | What it does | Main code |
| --- | --- | --- |
| React dashboard | GitHub sign-in, repository selection, Actions runs/artifacts, CI reports, suspect tests, investigations, quotas, explanations, issue action and live issue status | `src/App.tsx`, `src/styles.css` |
| Express API | OAuth/session handling, GitHub repository and Actions APIs, webhook verification, report/investigation endpoints, explanation and issue routes; serves built dashboard in production | `server/app.mjs`, `server/index.mjs` |
| Ingest worker | Exchanges a GitHub App JWT for an installation token, downloads JUnit artifacts, parses test results, stores run history and creates suspect detections | `worker/ingest.mjs`, `worker/ingest-processor.mjs` |
| Suspect detector | Uses historical test outcomes and failure/duration signals to flag candidates; it is a pre-screen, not a final flaky verdict | `worker/suspect-detector.mjs` |
| ML scorer | Sends suspect packets to the classifier API, validates its response, and admits jobs subject to per-installation quota | `worker/ml-scoring.mjs`, `worker/ml-scoring-processor.mjs`, `worker/ml-client.mjs` |
| Quota scheduler | Tracks 50 investigation tokens per installation, refills one every two hours, and dispatches waiting jobs | `server/quota-store.mjs`, `worker/quota-scheduler.mjs` |
| Rerun worker | Claims jobs with PostgreSQL leases, clones the recorded commit, and runs staged test campaigns in Docker | `worker/rerun.mjs`, `worker/rerun-processor.mjs`, `worker/rerun-docker.mjs` |
| Campaign analysis | Matches failures to the original JUnit signature, computes verdicts, and assesses perturbation causes | `server/campaign-analysis.mjs`, `server/failure-signature.mjs` |
| Evidence store | Saves rerun evidence and validated explanations in MongoDB; builds compact, redacted evidence packages | `server/explanation-evidence.ts` |
| Explanation service | Local FastAPI service using LangChain and Gemini; parses structured output, validates citations/confidence, retries once, and falls back to a deterministic template in the dashboard flow | `reruno_model_files/explanation_service.py`, `reruno_model_files/explanation_logic.py`, `server/local-explanation.mjs` |
| Issue service | Uses Octokit and the signed-in user's GitHub token to check for duplicate issues and create a concise issue | `server/github-issue.mjs` |
| Live issue status | Publishes issue outcomes over Redis Pub/Sub and delivers them to authenticated Socket.IO user rooms | `server/issue-socket.mjs` |

## Complete workflow

```mermaid
flowchart TD
  A[GitHub Actions completes] --> B[workflow_run webhook]
  B --> C[API verifies HMAC and enqueues delivery]
  C --> D[Ingest worker fetches artifacts and parses JUnit]
  D --> E[PostgreSQL run history and suspect detections]
  E --> F[ML scoring queue and classifier]
  F --> G[Quota admission and investigation queue]
  G --> H[Docker rerun campaign]
  H --> I[PostgreSQL campaign results]
  H --> J[MongoDB execution evidence]
  I --> K[Dashboard investigation]
  J --> L[Compact evidence package]
  L --> M[Gemini explanation, schema/citation checks, cache]
  M --> N[User explicitly requests issue]
  N --> O[Octokit duplicate check/create]
  O --> P[Redis Pub/Sub]
  P --> Q[Authenticated Socket.IO dashboard update]
```

1. A completed GitHub Actions `workflow_run` event reaches `/api/github/webhook`. The API checks the HMAC signature against the raw body and uses the delivery ID to deduplicate/enqueue the event in BullMQ.
2. The ingest worker obtains a short-lived installation token, caches it in Redis, downloads run artifacts, scans ZIP entries safely, parses JUnit XML, and stores run/test data in PostgreSQL. The repository workflow must upload JUnit XML as an artifact.
3. Historical rules mark possible suspects. Candidate packets go to a separate `ml-score` queue. The scorer calls `ML_MODEL_API_URL`, validates the prediction, reserves quota in PostgreSQL, and queues admitted investigations. Jobs that have no quota wait durably.
4. The rerun worker takes a PostgreSQL lease, fetches and verifies the exact commit, and runs tests in fresh constrained Docker containers. It uses staged baseline/perturbation attempts and matches failures to the original JUnit signature. Resource-killed and unrelated failures are excluded from the verdict.
5. Matching failures mixed with valid passes produce **flaky**. All valid attempts matching the failure produce **failing**. All passes with no reproduced failure produce **not reproduced**. Campaign cause confidence is based on comparing perturbation arms with unchanged controls.
6. Per-attempt output, stack traces, source contexts, and environment details are recorded in MongoDB. The evidence builder deduplicates failure signatures, builds a rerun table and failing-versus-passing difference, redacts secrets, trims logs/source to a token budget, and assigns evidence IDs.
7. The explanation endpoint calls the local Python service. LangChain uses `ChatGoogleGenerativeAI`; a Pydantic output parser and validators enforce the JSON schema, two-line explanation, evidence citations, and confidence cap. Invalid output gets one correction retry. If the model is unavailable or still invalid, the dashboard returns a clearly labeled deterministic template.
8. The dashboard offers issue creation only for a flaky investigation with a saved validated explanation. The API checks repository access and the current session, then Octokit lists existing issues. A stable test hash and issue hash are stored in issue-body markers. Redis prevents concurrent duplicates; an existing match is returned instead of creating another issue.
9. Issue created/existing/in-progress/failed status is published to Redis and forwarded by Socket.IO only to the authenticated user's room.

## Databases, queues, and runtime

| Service | Current use |
| --- | --- |
| PostgreSQL | Workflow runs, JUnit reports/test cases, suspect detections, investigation jobs/leases, campaign executions, and quota buckets |
| MongoDB | Rerun explanation evidence and cached validated explanations |
| Redis | BullMQ queues, installation-token cache, sessions in production, issue lock, and Pub/Sub events |
| Classifier API | Separate XGBoost prediction service loaded from `reruno_model_files/model.json`; it ranks candidates and is not the explanation LLM |
| Python explainer | Local FastAPI process on loopback, by default `127.0.0.1:8001`; API calls it through `LOCAL_EXPLANATION_URL` |
| Docker Engine | Rerun worker executes repository tests in containers on the worker host |

The standard development command `npm run dev` starts the API, ingest worker, and Vite dashboard. It does not start the ML scorer, rerun worker, or Python explainer. Run those separately when testing the complete investigation flow:

```text
npm run start:ml-scoring
npm run start:rerun
npm run start:explainer
```

`npm start` runs the API and serves `dist/` when `NODE_ENV=production`. Build it first with `npm run build`. `npm run start:worker` starts ingestion. Install Python dependencies with `python -m pip install -r reruno_model_files/explanation-requirements.txt` before starting the explainer.

## GitHub App setup

For a private manual test, create a development GitHub App set to **Only on this account**, install it only on a throwaway repository, and use a public HTTPS tunnel to your local API. Configure these App URLs from the same `PUBLIC_APP_URL` origin:

- Homepage: `PUBLIC_APP_URL`
- OAuth callback: `PUBLIC_APP_URL/api/auth/github/callback`
- Setup URL: `PUBLIC_APP_URL/api/github/setup`
- Webhook: `PUBLIC_APP_URL/api/github/webhook`

Grant repository permissions: Actions read, Contents read, Issues read/write, and the required repository metadata access. Subscribe to the `workflow_run` event. The webhook secret in the App must match `GITHUB_WEBHOOK_SECRET`. The App's PEM is used by ingestion/rerun workers; user OAuth tokens stay server-side. The App needs approval after permission changes.

To demonstrate the product, use an npm repository with `package-lock.json` or `npm-shrinkwrap.json` and an Actions workflow that uploads JUnit XML. Push completed workflow runs, wait for ingestion/scoring/reruns, open the investigation, request an explanation, and explicitly create the issue. Confirm the issue in the test repository and repeat the request to check deduplication.

## Configuration and secrets

The template is `.env.example`. Values belong in the ignored local `.env` or a deployment secret manager. Do not add values to this guide, Git, screenshots, frontend variables, or CI logs.

| Variable/file | Purpose | Sensitive? |
| --- | --- | --- |
| `GITHUB_CLIENT_ID` | Identifies the GitHub App in OAuth | No; public identifier |
| `GITHUB_CLIENT_SECRET` | Exchanges OAuth code and refresh token | **Yes** |
| `GITHUB_APP_ID` | Numeric App identity used to sign App JWTs | No, but keep with App configuration |
| `GITHUB_APP_SLUG` | App URL slug used for install links | No |
| `GITHUB_PRIVATE_KEY_PATH` and referenced PEM | Signs short-lived GitHub App JWTs for installation tokens | **PEM is highly sensitive** |
| `GITHUB_WEBHOOK_SECRET` | Verifies webhook HMAC signatures | **Yes** |
| `SESSION_SECRET` | Signs Express session cookies | **Yes; use a random value of at least 32 characters** |
| `PUBLIC_APP_URL`, `GITHUB_CALLBACK_URL` | Public frontend/API origin and OAuth callback | No; must match GitHub App settings |
| `GITHUB_API_URL`, `GITHUB_OAUTH_URL` | Optional GitHub Enterprise/API endpoint overrides | Usually no |
| `DATABASE_URL` | PostgreSQL connection and credentials | **May contain credentials** |
| `MONGODB_URI` | MongoDB connection and credentials | **May contain credentials** |
| `MONGODB_DATABASE` | Evidence database name | No |
| `REDIS_URL`, `REDIS_CACHE_URL` | Queue/session Redis and optional token-cache Redis | **May contain credentials** |
| `MODEL_API_KEY` | Authenticates calls to the separate classifier API | **Yes** |
| `ML_MODEL_API_URL` | Classifier API address | No |
| `GEMINI_API_KEY` or `GOOGLE_API_KEY` | Authenticates LangChain Gemini explanation requests | **Yes** |
| `GEMINI_EXPLANATION_MODEL_ID` | Selects the Gemini model | No |
| `LOCAL_EXPLANATION_URL` | API-to-explainer loopback URL | No |
| `RERUN_*`, `INGEST_CONCURRENCY`, `ML_*`, `INVESTIGATION_QUOTA_POLL_INTERVAL_MS` | Worker limits, Docker resources, queue rate/concurrency, and timeouts | No; tune carefully |

Optional live GitHub Actions test configuration:

- `GITHUB_ISSUE_TEST_TOKEN` (Actions secret): test token with Issues read/write access to a disposable repository. The live test creates and closes a real issue.
- `GITHUB_ISSUE_TEST_REPOSITORY` (Actions variable): `owner/repo` for that disposable repository.
- `GEMINI_API_KEY` (Actions secret): used only when manually enabling the live Gemini model test.

At the last local configuration check, Gemini/model keys and database/Redis/Mongo URLs were present. GitHub client credentials, App ID, webhook/session secrets, and the App PEM were missing. This is a status note, not a copy of any secret values; check `.env` before a real run because local configuration can change.

## Tests and what they prove

| Command/test | What it checks |
| --- | --- |
| `npm run test:ci` | Node tests, API behavior, queue/storage logic, issue service tests, and TypeScript/Vitest tests; CI writes JUnit reports |
| `npm run test:issue-e2e` | One full app flow through OAuth, Mongo evidence/cache, diagnosis, issue route, Octokit, Redis lock/PubSub, Socket.IO, and duplicate prevention; requires MongoDB and Redis |
| `python -m unittest reruno_model_files.test_explanation_logic` | Pydantic schema, evidence citation/confidence validation, and two-line response constraints |
| `npm run build` | TypeScript dashboard check and production Vite bundle |
| `server/github-issue.live.test.mjs` | Optional manual GitHub API test that creates and closes a real issue |
| `reruno_model_files/test_explanation_live.py` | Optional live Gemini response/schema test |
| `server/ingest-e2e.integration.test.mjs` | Webhook/queue/ingest/JUnit/PostgreSQL path with a controlled GitHub API fixture |

`.github/workflows/ci.yml` starts Redis, PostgreSQL, and MongoDB, runs the standard tests, the issue end-to-end test, Python schema tests, and the production build. Live GitHub and Gemini tests are opt-in workflow-dispatch inputs and require the corresponding Actions secret/variable configuration. The issue E2E test uses real MongoDB and Redis services with deterministic model/GitHub API fixtures; it does not create an external GitHub issue.

## Current limits and launch considerations

- Reruns currently support npm repositories using `package-lock.json` or `npm-shrinkwrap.json`; workspaces and private npm registries are not supported.
- Suspect detection is a cheap historical pre-screen. Test-order and parallel/sequential signals are not yet available from the current data.
- Reruns use the local Docker Engine. Keep the first demo restricted to repositories you control; do not expose the Docker host or runner to arbitrary public repositories.
- The explainer is loopback-only by default. Keep it colocated with the API or implement authenticated private networking before separating those processes.
- The README's result metrics are not measured yet. No cause-accuracy or production-scale claims are established.
- Multi-machine reruns, additional package managers, broader benchmark/evaluation, and production-grade isolated runner infrastructure remain future work.

## Repository map

```text
src/                    React dashboard
server/                 Express API, stores, queues, evidence, campaign analysis, issues
worker/                 Webhook ingestion, scoring, quotas, Docker reruns
reruno_model_files/     Python classifier and LangChain/Gemini explanation service
db/schema.sql           PostgreSQL schema
.github/workflows/ci.yml CI services, test commands, optional live test switches
.env.example            Configuration names and local defaults; no real credentials
README.md               Setup and user-facing project overview
ARCHITECTURE.md         Design and failure-mode details
ROADMAP.md              Planned milestones and future work
```
