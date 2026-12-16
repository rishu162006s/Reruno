# Reruno

Detect flaky tests in GitHub repositories, reproduce them in sandboxed containers, and explain why they fail.

> **Status:** in development. Progress is tracked in [ROADMAP.md](ROADMAP.md) and the full design is in [ARCHITECTURE.md](ARCHITECTURE.md). "FlakeHunter" is a working name.

## Dashboard demo

This repository includes a responsive React dashboard prototype with a simulated GitHub sign-in, example repositories and test results, quota and CI metrics, and downloadable sample JUnit XML reports.

Run the frontend locally:

```bash
npm install
npm run dev
```

Open the local URL printed by Vite and choose **Continue with GitHub** or **Explore the dashboard**. The demo profile is `rishu162006s`; no password is required. GitHub OAuth and backend services are not connected, and all displayed data is sample data. Use the profile button in the dashboard sidebar to sign out.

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

## Repository layout

```
.
├── apps/
│   ├── api/             Express API: webhooks, dashboard API, auth
│   ├── worker/          BullMQ workers: ingest, rerun, explain
│   └── dashboard/       React dashboard
├── services/
│   └── analysis/        Python service: classifier, templates, LLM gateway
├── demo/
│   └── flaky-demo/      Test target with planted flaky tests (ground truth)
├── docs/
│   └── diagrams/        Architecture diagrams
├── .github/workflows/   CI for this repository
├── ARCHITECTURE.md
├── ROADMAP.md
└── README.md
```

## Quick start (local infrastructure)

Prerequisites: Docker, Node.js 20 or newer, Python 3.11 or newer.

```bash
cp .env.example .env
docker compose up -d
docker compose ps
```

This starts MongoDB, two Redis instances (one for queues, one for cache) and MinIO. Application code arrives milestone by milestone, so the commands for each app are added to its own README as it lands. Start with [ROADMAP.md](ROADMAP.md).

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