# Reruno

Collect GitHub CI history, rank possible flaky-test suspects, and run controlled Node/npm reruns in local Docker containers. The rerun worker is a first local implementation; scaling beyond one machine is deferred.

> **Status:** in development. Progress is tracked in [ROADMAP.md](ROADMAP.md) and the full design is in [ARCHITECTURE.md](ARCHITECTURE.md). "Reruno" is a working name.

## Dashboard and GitHub App setup

The dashboard signs users in through the GitHub App OAuth flow. Repository selection happens on GitHub's App installation screen; Reruno then shows repositories the signed-in user can access. Recent Actions runs and uploaded artifacts are read from GitHub; processed JUnit summaries and downloadable XML are stored in PostgreSQL. OAuth credentials and access tokens are handled only by the server. Users can explicitly create a GitHub issue from a validated flaky diagnosis; Reruno hashes the test/failure identity, checks open and closed issues to avoid duplicates, and sends status to authenticated dashboard sessions through Redis Pub/Sub and Socket.IO.

### Configure the GitHub App

1. Create a GitHub App and set its **Homepage URL** to the public frontend URL.
2. Set its **Callback URL** to `{PUBLIC_APP_URL}/api/auth/github/callback`.
3. Set its **Setup URL** to `{PUBLIC_APP_URL}/api/github/setup`.
4. Set `GITHUB_APP_SLUG` to the App's URL slug.
5. Grant **Actions: read-only** repository permission to display workflow runs and download uploaded artifacts, **Contents: read-only** so the rerun worker can clone the exact commit, and **Issues: read and write** so Reruno can create diagnosis issues. GitHub's repository metadata permission is required for installed-repository listing. Approve the permission update for the existing installation.
6. Copy the App's client ID, client secret, and numeric App ID into your local `.env`, and save the generated private key as `.secrets/reruno.private-key.pem`. Never put the secret, private key, or OAuth tokens in frontend variables.
7. Set the GitHub App's **Webhook URL** to `{PUBLIC_APP_URL}/api/github/webhook`, configure a webhook secret, and subscribe to the **Workflow runs** event. Put the exact same secret in `GITHUB_WEBHOOK_SECRET`.

For local development, create `.env` from `.env.example`, set the GitHub App values and a random `SESSION_SECRET` of at least 32 characters, and place the downloaded PEM key at `.secrets/reruno.private-key.pem` (or update `GITHUB_PRIVATE_KEY_PATH`). `.env` and `.secrets/` are ignored by Git. For a real GitHub redirect and webhook delivery, expose the local app through an HTTPS tunnel and use that HTTPS URL consistently for `PUBLIC_APP_URL`, the App homepage, setup URL, callback URL, and webhook URL.

Install the explanation service dependencies with `python -m pip install -r reruno_model_files/explanation-requirements.txt`. Investigation explanations use LangChain's `ChatGoogleGenerativeAI` through the local explanation API. Set `GEMINI_API_KEY` (or `GOOGLE_API_KEY`), then run `npm run start:explainer` alongside the API. The default is `gemini-3.5-flash-lite`; set `GEMINI_EXPLANATION_MODEL_ID` to select another Gemini model. Gemini offers free usage for eligible models, with per-model/project quotas shown in Google AI Studio; the free tier may use submitted content to improve Google's products. Rerun source, stack traces, environment details, and logs are sent to Gemini, so use this only where your repository data policy allows it. The dashboard uses a deterministic template if the provider is unavailable, over quota, or returns invalid output. A live model smoke test is available as a manual CI workflow run and requires the `GEMINI_API_KEY` repository secret. The live GitHub issue test is also manual: configure `GITHUB_ISSUE_TEST_TOKEN` as a repository secret and `GITHUB_ISSUE_TEST_REPOSITORY` as a repository variable for a disposable test repository. It creates and closes a real issue to verify the API token and Issues: write permission.

Start Redis and PostgreSQL locally (Docker required):

```bash
docker run --name reruno-redis -p 6379:6379 -v reruno_redis_data:/data -d redis:7-alpine redis-server --appendonly yes --maxmemory-policy noeviction
```

```powershell
docker run --name reruno-postgres -p 5432:5432 -e POSTGRES_USER=reruno -e POSTGRES_PASSWORD=reruno -e POSTGRES_DB=reruno -v reruno_postgres_data:/var/lib/postgresql/data -d postgres:16-alpine
```

```bash
npm install
npm run dev
```

Open the Vite URL and choose **Continue with GitHub**, or choose **Install Reruno on GitHub** to install it and select repositories. The setup URL returns the user to OAuth and then to the dashboard. Use the profile menu to sign out.

GitHub does not generate JUnit XML automatically. A repository's workflow must run its test reporter and upload the XML as a workflow artifact. This project's CI creates `test-results/junit.xml` and uploads it as `junit-report`. Reruno scans completed-run artifact ZIPs for JUnit XML; unrelated XML files are ignored.

The API verifies `X-Hub-Signature-256` against the exact raw request body and accepts completed `workflow_run` events only. It normalizes the installation ID, repository, run ID, commit SHA, and conclusion, enqueues the metadata in BullMQ using the GitHub delivery ID as the job ID, and responds `200` after enqueueing. Queue retries use exponential backoff; completed jobs are retained for up to 30 days, subject to a 100,000-job retention cap, to deduplicate redeliveries.

The ingest worker creates a short-lived RS256 GitHub App JWT, exchanges it for an installation token, and caches the token in Redis until shortly before expiry. It downloads workflow artifacts, scans ZIP entries without extracting them to disk, parses JUnit test cases, and stores run metadata, test summaries, individual test outcomes, and the original XML in PostgreSQL. A cheap rule-based pre-screen checks up to 20 observations per test and stores explainable suspect evidence; it does not call an ML model or confirm a test as flaky. Test-order and parallel/sequential signals remain unavailable until controlled reruns record those conditions. The CI reports tab shows summaries, suspect evidence, and XML downloads. Large archives/XML files are skipped at configured safety limits.

Suspects are packetized and sent to the separate BullMQ `ml-score` queue, with the GitHub App installation ID carried outside the unchanged model packet. Start `npm run start:ml-scoring` as a separate process with `MODEL_API_KEY` set to the same secret as the Render model service. The scorer posts packets to `ML_MODEL_API_URL` (defaults to `https://flaky-test-api.onrender.com`) using the `X-API-Key` header and validates the probability response. It reserves one token from that installation's PostgreSQL quota bucket before adding a deduplicated investigation job to `investigate`; exhausted buckets keep jobs durably in `waiting_for_quota`.

Each GitHub App installation has a capacity of 50 investigation tokens and refills one token every two hours, capped at 50. The ML scorer's scheduler polls every 15 seconds by default (`INVESTIGATION_QUOTA_POLL_INTERVAL_MS`) to refill buckets, promote waiting investigations by probability, and retry queue dispatch from PostgreSQL if a process stopped between reservation and Redis enqueue. The authenticated dashboard shows tokens and waiting investigations per installation and refreshes quota status every 30 seconds. The investigation queue remains priority ordered (lower BullMQ priority number means higher probability).

Run `npm run start:rerun` to start the local rerun worker. It claims each admitted investigation under a PostgreSQL lease, renews the lease while working, and returns expired jobs to the queue for another worker attempt. It shallow-fetches and verifies the recorded commit, records exact npm lockfile dependencies and Node/npm versions, and caches a tenant-scoped dependency image using the lockfile, package manifest, platform, runtime, and immutable base-image digest. A durable campaign runs 50 unchanged attempts; only failures matching the original JUnit signature trigger up to 50 additional unchanged attempts. Otherwise, up to 80 perturbation attempts are selected with UCB1 across CPU, timezone/locale, test concurrency/order, and a 50 ms timer-delay arm. Each attempt uses a fresh container with network disabled, a read-only root filesystem, bounded writable `/tmp`, and CPU, memory, process, and time limits. PostgreSQL records bounded logs, truncation state, exit/duration, resource-limit outcomes, perturbation config, matching failure clusters, and representative stack traces. Mixed matching failures and passes are **flaky**; all valid runs matching the failure are **failing**; all passes are **not reproduced**. Unmatched errors and resource-killed runs do not count as evidence; if no valid evidence remains, the result is **failing · suspected**. The dashboard's Investigations tab shows these outcomes and reports a perturbation cause as confirmed only after at least two matching failures under that condition and none in unchanged controls; weaker evidence is labeled suspected. The worker currently supports npm projects with `package-lock.json` or `npm-shrinkwrap.json`; package workspaces and private npm registries are not supported in this local version. Use a dedicated machine/VM and do not expose its Docker Engine to untrusted users.

The ML scorer defaults to concurrency 2 and a shared BullMQ rate limit of 30 model requests per 60 seconds. Tune these with `ML_SCORING_CONCURRENCY`, `ML_API_RATE_LIMIT_MAX`, and `ML_API_RATE_LIMIT_DURATION_MS` to match Render capacity. Model failures retry in the scoring queue and do not block CI ingestion. Set `ML_API_TIMEOUT_MS` for the upstream request timeout. Use the same Redis instance for both queues so BullMQ's rate limit and job state are shared across scorer replicas.

The included GitHub Actions workflow runs tests, emits/uploads JUnit XML, and builds the dashboard on pushes to `main` and pull requests. Redis and PostgreSQL services run the queue and storage integration tests. Local operation requires Docker Engine in addition to Redis and PostgreSQL. Run the API, ingestion worker, ML scoring worker, and rerun worker as separate processes (`npm start`, `npm run start:worker`, `npm run start:ml-scoring`, and `npm run start:rerun`); use a private, non-evicting Redis instance for queue/session state and a separate cache Redis where available.

The development server uses in-memory sessions. For production, build the frontend with `npm run build`, then run `npm start`; the API serves the built dashboard. Production must use HTTPS, private Redis, and PostgreSQL configured with `NODE_ENV=production`, `REDIS_URL`, and `DATABASE_URL`.

Run the API integration tests and production frontend build with:

```bash
npm test
npm run build
```

`npm test` skips the PostgreSQL and Redis integration tests unless `DATABASE_URL` and `REDIS_URL` point to running services. CI starts both services and runs `npm run test:ci`, which uses Node's JUnit reporter and writes `test-results/junit.xml`. Rerun executor unit tests use mocked Git and Docker commands; the PostgreSQL lease-recovery and campaign-stage test runs in CI with the database service. To additionally exercise a synthetic repository against the local Docker Engine, run `$env:RERUN_DOCKER_INTEGRATION='1'; node --test worker/rerun-docker.integration.test.mjs` in PowerShell.

CI also runs `npm run test:issue-e2e` with its MongoDB and Redis services. This follows one investigation through OAuth, Mongo evidence collection and explanation caching, issue creation and hash deduplication through Octokit, Redis Pub/Sub, and authenticated Socket.IO delivery. GitHub's REST API is served by a local HTTP fixture in this deterministic test; the separate manual live GitHub test creates and closes a real issue in a configured disposable repository.

With both services available, `server/ingest-e2e.integration.test.mjs` exercises signed webhook attempts through BullMQ, the ingest worker, JUnit parsing, the rule-based suspect detector, PostgreSQL persistence, and XML retrieval. It uses real Redis and PostgreSQL while mocking GitHub's API. `worker/suspect-detector.test.mjs` covers the deterministic thresholds and evidence signals; a real GitHub delivery additionally requires a configured GitHub App and public HTTPS webhook URL.

## What it does

FlakeHunter is a GitHub App. After it is installed on a repository, it:

1. Watches CI runs and records every test result.
2. Uses a cheap historical pre-screen to flag likely suspects and store the evidence.
3. Rank candidates with the ML classifier and queue quota-approved investigations.
4. Re-run supported npm tests against the exact commit through staged, resource-limited local Docker campaigns.
5. Compare failure output with the original JUnit signature, cluster matching failures, and persist a verdict and per-attempt evidence.
6. Shows CI reports, suspect evidence, campaign verdicts, and representative failure stacks on the dashboard.

The verdict never depends on an LLM. An LLM is optional polish for the written explanation.

## Why it exists

A flaky test passes and fails on the same code. CI usually retries it and moves on, so nobody learns the cause and teams lose hours. FlakeHunter automates what developers do by hand: rerun the test, vary the conditions, and compare failing runs with passing ones.

## How it works

```
CI finishes -> GitHub webhook (metadata only) -> API verifies and queues
  -> ingest worker exchanges an App JWT for a cached installation token
  -> download artifacts -> parse JUnit XML -> persist run and test cases in PostgreSQL
  -> inexpensive historical rules persist suspected tests and evidence
  -> ML ranking -> quota admission -> lease-based local Docker reruns
  -> staged rerun campaign stores flaky/not-reproduced outcomes
  -> report posted as a GitHub issue and shown on the dashboard
```

See [ARCHITECTURE.md](ARCHITECTURE.md) for the data model, queues, caching, failure handling and scaling notes.

## Tech stack

| Area | Choice |
| --- | --- |
| API and workers | Node.js, TypeScript, Express |
| Queues | BullMQ on Redis |
| Workflow and JUnit data | PostgreSQL |
| Future tenant/investigation data | MongoDB (planned) |
| Run history (later) | ClickHouse |
| Logs and artifacts | MinIO (S3 compatible) |
| Sandboxing | Local Docker Engine, driven through the Docker CLI |
| Analysis service | Python, FastAPI, scikit-learn, LangChain (optional explanations) |
| Dashboard | React, TypeScript |
| Local infrastructure | Docker Compose |

## Current repository layout

```
.
├── server/              Express API, PostgreSQL report store, OAuth and BullMQ
├── worker/              Ingestion, scoring, quota scheduling and local rerun workers
├── db/schema.sql        PostgreSQL workflow, report, campaign and execution schema
├── src/                 React dashboard
├── .env.example         GitHub App and session configuration template
├── ARCHITECTURE.md
├── ROADMAP.md
└── README.md
```

Webhook verification, BullMQ delivery, artifact/JUnit ingestion, PostgreSQL persistence, XML downloads, heuristic suspect detection, ML scoring, quota admission, and staged local Node/npm Docker rerun campaigns are implemented. Campaign verdicts, matching-failure clusters, timer-delay perturbation, and authenticated dashboard reports are implemented; multi-machine execution and alternate package managers remain planned.

## Local development

Prerequisites: Node.js 20 or newer, Docker Engine, Redis, PostgreSQL, and a configured GitHub App. Follow the [Dashboard and GitHub App setup](#dashboard-and-github-app-setup) section, then run `npm install` and `npm run dev`. Set `DATABASE_URL` in `.env`; the API and workers create the schema on startup.

## Results

Not measured yet. This table is filled from the benchmark described in the Evaluation section of [ARCHITECTURE.md](ARCHITECTURE.md).

| Metric | Result |
| --- | --- |
| Planted flaky tests with the correct cause identified | - |
| Real open-source flaky tests reproduced | - |
| Reruns needed compared with blind retrying | - |
| Webhook response time (p99) | - |
| Throughput at N concurrent investigations | - |

## Security

Never commit the GitHub App private key, webhook secret or API keys. Keep them in `.env` (ignored by git) or a secrets manager. See the Security section of [ARCHITECTURE.md](ARCHITECTURE.md).

## License

MIT. See [LICENSE](LICENSE).
