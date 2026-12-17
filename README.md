# Reruno

Detect flaky tests in GitHub repositories, reproduce them in sandboxed containers, and explain why they fail.

> **Status:** in development. Progress is tracked in [ROADMAP.md](ROADMAP.md) and the full design is in [ARCHITECTURE.md](ARCHITECTURE.md). "FlakeHunter" is a working name.

## Dashboard and GitHub App setup

The dashboard signs users in through the GitHub App OAuth flow. Repository selection happens on GitHub's App installation screen; Reruno then shows the repositories selected for installations the signed-in user can access. The dashboard reads installed repositories, recent GitHub Actions runs, and run artifacts directly from GitHub. OAuth credentials and access tokens are handled only by the server.

### Configure the GitHub App

1. Create a GitHub App and set its **Homepage URL** to the public frontend URL.
2. Set its **Callback URL** to `{PUBLIC_APP_URL}/api/auth/github/callback`.
3. Set its **Setup URL** to `{PUBLIC_APP_URL}/api/github/setup`.
4. Set `GITHUB_APP_SLUG` to the App's URL slug.
5. Grant **Actions: read-only** repository permission to display workflow runs and download uploaded artifacts. GitHub's repository metadata permission is required for installed-repository listing.
6. Copy the App's client ID and client secret into your local environment. Never put the secret or OAuth tokens in frontend variables.

For local development, create `.env` from `.env.example`, set `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, and a random `SESSION_SECRET` of at least 32 characters. For a real GitHub redirect, expose the local app through an HTTPS tunnel and use that HTTPS URL consistently for `PUBLIC_APP_URL`, the App homepage, setup URL, and callback URL.

```bash
npm install
npm run dev
```

Open the Vite URL and choose **Continue with GitHub**, or choose **Install Reruno on GitHub** to install it and select repositories. The setup URL returns the user to OAuth and then to the dashboard. Use the profile menu to sign out.

The dashboard's repository list, Actions runs, and artifact ZIP downloads are live. Flaky-test counts, fixed-test counts, quota, and parsed JUnit results are intentionally shown as unavailable until the planned webhook ingestion and analysis workers are implemented. A run artifact contains JUnit XML only if the repository's workflow uploads it.

The development server uses in-memory sessions. For production, build the frontend with `npm run build`, then run `npm start`; the API serves the built dashboard. Production must use HTTPS and a private Redis instance configured with `NODE_ENV=production` and `REDIS_URL`.

Run the API integration tests and production frontend build with:

```bash
npm test
npm run build
```

## What it does

FlakeHunter is a GitHub App. After it is installed on a repository, it:

1. Watches CI runs and records every test result.
2. Flags suspicious failures (for example, a test that failed and then passed on the same commit).
3. Reruns the suspect many times in restricted Docker containers, varying CPU limits, timer delays and test order.
4. Decides from the statistics whether the test is flaky, not flaky, or could not be reproduced.
5. Names the likely cause and posts a report to a GitHub issue, with the failure rate and a command to reproduce it.
6. Shows trends and investigations on a dashboard.

The verdict never depends on an LLM. An LLM is optional polish for the written explanation.

## Why it exists

A flaky test passes and fails on the same code. CI usually retries it and moves on, so nobody learns the cause and teams lose hours. FlakeHunter automates what developers do by hand: rerun the test, vary the conditions, and compare failing runs with passing ones.

## How it works

```
CI finishes -> GitHub webhook (metadata only) -> API verifies and queues
  -> ingest worker downloads and parses the JUnit report
  -> rules flag suspects -> admission gate checks quota, duplicates, load
  -> rerun worker clones the commit, builds an image, runs N sandboxed reruns
  -> statistics give the verdict -> classifier names the cause
  -> report posted as a GitHub issue and shown on the dashboard
```

See [ARCHITECTURE.md](ARCHITECTURE.md) for the data model, queues, caching, failure handling and scaling notes.

## Tech stack

| Area | Choice |
| --- | --- |
| API and workers | Node.js, TypeScript, Express |
| Queues | BullMQ on Redis |
| Core data | MongoDB |
| Run history (later) | ClickHouse |
| Logs and artifacts | MinIO (S3 compatible) |
| Sandboxing | Docker, driven from Node with dockerode |
| Analysis service | Python, FastAPI, scikit-learn, LangChain (optional explanations) |
| Dashboard | React, TypeScript |
| Local infrastructure | Docker Compose |

## Current repository layout

```
.
├── server/              Express API: GitHub OAuth, installations, Actions and artifacts
├── src/                 React dashboard
├── .env.example         GitHub App and session configuration template
├── ARCHITECTURE.md
├── ROADMAP.md
└── README.md
```

The webhook ingestion, flaky-test analysis, and rerun workers described in the architecture are planned components and are not implemented yet.

## Local development

Prerequisites: Node.js 20 or newer and a configured GitHub App. Follow the [Dashboard and GitHub App setup](#dashboard-and-github-app-setup) section, then run `npm install` and `npm run dev`. The dashboard currently reads repositories, Actions runs, and artifacts from GitHub; no Docker Compose environment is required for this integration.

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