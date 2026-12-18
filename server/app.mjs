import crypto from "node:crypto";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import express from "express";
import session from "express-session";
import {
  createTemplateExplanation,
  validateLocalExplanation,
} from "./local-explanation.mjs";

const API_VERSION = "2022-11-28";
const WORKFLOW_CONCLUSIONS = new Set([
  "success",
  "failure",
  "neutral",
  "cancelled",
  "timed_out",
  "action_required",
  "stale",
  "skipped",
]);

export function validateConfig(config) {
  const required = ["clientId", "clientSecret", "sessionSecret", "webhookSecret", "publicUrl", "callbackUrl"];
  const missing = required.filter((key) => !config[key]);
  if (missing.length) {
    throw new Error(`Missing GitHub app configuration: ${missing.join(", ")}`);
  }
  if (config.sessionSecret.length < 32) {
    throw new Error("SESSION_SECRET must contain at least 32 characters.");
  }
  if (config.nodeEnv === "production" &&
      (new URL(config.publicUrl).protocol !== "https:" || new URL(config.callbackUrl).protocol !== "https:")) {
    throw new Error("PUBLIC_APP_URL and GITHUB_CALLBACK_URL must use HTTPS in production.");
  }
}

export function createSessionMiddleware({ config, sessionStore } = {}) {
  return session({
    name: "reruno.sid",
    secret: config.sessionSecret,
    resave: false,
    saveUninitialized: false,
    ...(sessionStore ? { store: sessionStore } : {}),
    cookie: {
      httpOnly: true,
      sameSite: "lax",
      secure: config.nodeEnv === "production",
      maxAge: 8 * 60 * 60 * 1000,
    },
  });
}

function safeEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function hashExplanationEvidence(collected) {
  return crypto.createHash("sha256")
    .update(JSON.stringify({ evidence: collected.evidence, evidenceIds: collected.evidenceIds }))
    .digest("hex");
}

function getNextPage(linkHeader, currentUrl) {
  if (!linkHeader) return null;
  const nextLink = linkHeader.split(",").find((part) => part.includes('rel="next"'));
  if (!nextLink) return null;
  const match = nextLink.match(/<([^>]+)>/);
  if (!match) return null;
  const nextUrl = new URL(match[1]);
  if (nextUrl.origin !== currentUrl.origin) {
    throw new Error("GitHub API returned a pagination link for an unexpected host.");
  }
  return nextUrl;
}

export function createApp({
  config,
  fetchImpl = globalThis.fetch,
  sessionStore,
  sessionMiddleware: sharedSessionMiddleware,
  reportStore,
  quotaStore,
  rerunStore,
  explanationStore,
  createInvestigationIssue,
  explain,
  logger = console,
  onWorkflowRun,
}) {
  validateConfig(config);
  if (config.nodeEnv === "production" && !sessionStore) {
    throw new Error("A shared Redis session store is required in production.");
  }
  if (typeof onWorkflowRun !== "function") {
    throw new Error("A workflow run queue handler is required.");
  }
  if (!reportStore ||
      typeof reportStore.listWorkflowReports !== "function" ||
      typeof reportStore.getXmlReport !== "function") {
    throw new Error("A PostgreSQL CI report store is required.");
  }
  if (quotaStore && typeof quotaStore.getStatus !== "function") {
    throw new Error("A PostgreSQL investigation quota store is required.");
  }
  if (rerunStore && typeof rerunStore.listCampaignReports !== "function") {
    throw new Error("A PostgreSQL rerun campaign store is required.");
  }
  if (explanationStore &&
      (typeof explanationStore.collect !== "function" ||
       typeof explanationStore.getCached !== "function" ||
       typeof explanationStore.saveExplanation !== "function")) {
    throw new Error("A MongoDB explanation evidence store is required.");
  }
  if (explain !== undefined && typeof explain !== "function") {
    throw new Error("The local explanation model client must be a function.");
  }
  if (createInvestigationIssue !== undefined && typeof createInvestigationIssue !== "function") {
    throw new Error("The GitHub investigation issue service must be a function.");
  }
  const app = express();
  const apiBase = config.apiBase ?? "https://api.github.com";
  const oauthBase = config.oauthBase ?? "https://github.com";

  if (config.nodeEnv === "production") app.set("trust proxy", 1);
  app.use(express.json({
    limit: "1mb",
    verify: (req, _res, rawBody) => {
      req.rawBody = Buffer.from(rawBody);
    },
  }));
  app.use(sharedSessionMiddleware ?? createSessionMiddleware({ config, sessionStore }));

  async function githubRequest(pathOrUrl, token, options = {}) {
    const url = pathOrUrl instanceof URL ? pathOrUrl : new URL(pathOrUrl, apiBase);
    const response = await fetchImpl(url, {
      ...options,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": API_VERSION,
        "User-Agent": "Reruno-GitHub-App",
        ...options.headers,
      },
    });
    if (!response.ok) {
      const error = new Error(`GitHub returned ${response.status} for an API request.`);
      error.status = response.status;
      throw error;
    }
    return response;
  }

  async function githubJson(pathOrUrl, token, options) {
    return (await githubRequest(pathOrUrl, token, options)).json();
  }

  async function githubCollection(path, property, token) {
    let url = new URL(path, apiBase);
    const items = [];
    while (url) {
      const response = await githubRequest(url, token);
      const body = await response.json();
      if (!Array.isArray(body[property])) {
        throw new Error(`GitHub returned an unexpected response for ${path}.`);
      }
      items.push(...body[property]);
      url = getNextPage(response.headers.get("link"), url);
    }
    return items;
  }

  async function getVisibleRepositoryInstallations(req, fullName) {
    const accessToken = await getSessionToken(req);
    const installations = await githubCollection(
      "/user/installations?per_page=100",
      "installations",
      accessToken,
    );
    const repositoriesByInstallation = await Promise.all(installations.map(async (installation) => {
      const repositories = await githubCollection(
        `/user/installations/${installation.id}/repositories?per_page=100`,
        "repositories",
        accessToken,
      );
      return repositories.some((repository) =>
        typeof repository.full_name === "string" &&
        repository.full_name.toLowerCase() === fullName.toLowerCase())
        ? installation.id
        : null;
    }));
    return repositoriesByInstallation.filter((installationId) => installationId !== null);
  }

  async function getSessionToken(req) {
    if (!req.session.githubToken) {
      const error = new Error("GitHub authorization has expired.");
      error.status = 401;
      throw error;
    }
    const expiresAt = req.session.githubTokenExpiresAt;
    if (!expiresAt || Date.now() < expiresAt - 60_000) return req.session.githubToken;
    if (!req.session.githubRefreshToken) {
      const error = new Error("GitHub authorization has expired.");
      error.status = 401;
      throw error;
    }
    const response = await fetchImpl(new URL("/login/oauth/access_token", oauthBase), {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": "Reruno-GitHub-App",
      },
      body: JSON.stringify({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        grant_type: "refresh_token",
        refresh_token: req.session.githubRefreshToken,
      }),
    });
    const refreshed = await response.json();
    if (!response.ok || refreshed.error || typeof refreshed.access_token !== "string") {
      const error = new Error("GitHub authorization has expired.");
      error.status = 401;
      throw error;
    }
    req.session.githubToken = refreshed.access_token;
    req.session.githubTokenExpiresAt = Number.isFinite(Number(refreshed.expires_in))
      ? Date.now() + Number(refreshed.expires_in) * 1000
      : null;
    req.session.githubRefreshToken = refreshed.refresh_token ?? null;
    return req.session.githubToken;
  }

  function requireAuthentication(req, res, next) {
    if (!req.session.githubToken || !req.session.githubUser) {
      return res.status(401).json({ error: "Sign in with GitHub to continue." });
    }
    next();
  }

  function validRepositoryParams(req, res, next) {
    const { owner, repo } = req.params;
    if (!/^[A-Za-z0-9_.-]{1,100}$/.test(owner) || !/^[A-Za-z0-9_.-]{1,100}$/.test(repo)) {
      return res.status(400).json({ error: "Invalid repository name." });
    }
    next();
  }

  function redirectToLoginError(res, error) {
    const query = new URLSearchParams({ authError: error });
    res.redirect(`${config.publicUrl}/?${query}`);
  }

  app.get("/api/health", (_req, res) => res.json({ ok: true }));

  app.post("/api/github/webhook", async (req, res, next) => {
    const signatureMatch = req.get("x-hub-signature-256")?.match(/^sha256=([a-f0-9]{64})$/i);
    if (!signatureMatch || !req.rawBody) {
      return res.status(401).json({ error: "Missing or invalid GitHub webhook signature." });
    }
    const expectedSignature = crypto.createHmac("sha256", config.webhookSecret).update(req.rawBody).digest();
    const receivedSignature = Buffer.from(signatureMatch[1], "hex");
    if (receivedSignature.length !== expectedSignature.length ||
        !crypto.timingSafeEqual(receivedSignature, expectedSignature)) {
      return res.status(401).json({ error: "Missing or invalid GitHub webhook signature." });
    }

    if (req.get("x-github-event") !== "workflow_run") {
      return res.status(200).json({ accepted: true, ignored: true, reason: "unsupported_event" });
    }

    const deliveryId = req.get("x-github-delivery");
    const payload = req.body;
    if (typeof deliveryId !== "string" || !/^[A-Za-z0-9-]{1,128}$/.test(deliveryId)) {
      return res.status(400).json({ error: "Missing or invalid GitHub delivery ID." });
    }
    if (payload?.action !== "completed") {
      return res.status(200).json({ accepted: true, ignored: true, reason: "unsupported_workflow_action" });
    }

    const repository = payload.repository;
    const owner = repository?.owner;
    const workflowRun = payload.workflow_run;
    const validId = (id) => Number.isSafeInteger(id) && id > 0;
    const validSha = (sha) => typeof sha === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sha);
    if (!validId(payload.installation?.id) ||
        !validId(repository?.id) ||
        typeof repository.name !== "string" ||
        typeof repository.full_name !== "string" ||
        typeof owner?.login !== "string" ||
        repository.full_name.toLowerCase() !== `${owner.login}/${repository.name}`.toLowerCase() ||
        !validId(workflowRun?.id) ||
        !validSha(workflowRun?.head_sha) ||
        workflowRun.status !== "completed" ||
        !WORKFLOW_CONCLUSIONS.has(workflowRun.conclusion)) {
      return res.status(400).json({ error: "GitHub workflow_run payload is missing required metadata." });
    }

    const metadata = {
      deliveryId,
      installationId: payload.installation.id,
      repository: {
        id: repository.id,
        name: repository.name,
        fullName: repository.full_name,
        owner: owner.login,
        private: Boolean(repository.private),
        defaultBranch: typeof repository.default_branch === "string" ? repository.default_branch : null,
      },
      run: {
        id: workflowRun.id,
        workflowId: validId(workflowRun.workflow_id) ? workflowRun.workflow_id : null,
        name: typeof workflowRun.name === "string" ? workflowRun.name : null,
        number: validId(workflowRun.run_number) ? workflowRun.run_number : null,
        attempt: validId(workflowRun.run_attempt) ? workflowRun.run_attempt : 1,
        branch: typeof workflowRun.head_branch === "string" ? workflowRun.head_branch : null,
        commitSha: workflowRun.head_sha,
        event: typeof workflowRun.event === "string" ? workflowRun.event : null,
        conclusion: workflowRun.conclusion,
        url: typeof workflowRun.html_url === "string" ? workflowRun.html_url : null,
        createdAt: typeof workflowRun.created_at === "string" ? workflowRun.created_at : null,
        updatedAt: typeof workflowRun.updated_at === "string" ? workflowRun.updated_at : null,
      },
    };

    try {
      await onWorkflowRun(metadata);
      res.status(200).json({ accepted: true, deliveryId });
    } catch (error) {
      const handoffError = new Error("Workflow metadata handoff failed.");
      handoffError.status = 503;
      handoffError.cause = error;
      next(handoffError);
    }
  });

  app.get("/api/github/setup", (req, res) => {
    const installationId = req.query.installation_id;
    if (typeof installationId !== "string" || !/^\d+$/.test(installationId)) {
      return res.status(400).send("GitHub did not provide a valid installation ID.");
    }
    req.session.pendingInstallationId = installationId;
    res.redirect("/api/auth/github");
  });

  app.get("/api/auth/github", (req, res, next) => {
    const pendingInstallationId = req.session.pendingInstallationId;
    req.session.regenerate((error) => {
      if (error) return next(error);
      const state = crypto.randomBytes(32).toString("hex");
      req.session.oauthState = state;
      if (pendingInstallationId) req.session.pendingInstallationId = pendingInstallationId;
      const authorizeUrl = new URL("/login/oauth/authorize", oauthBase);
      authorizeUrl.searchParams.set("client_id", config.clientId);
      authorizeUrl.searchParams.set("redirect_uri", config.callbackUrl);
      authorizeUrl.searchParams.set("state", state);
      authorizeUrl.searchParams.set("allow_signup", "false");
      res.redirect(authorizeUrl.toString());
    });
  });

  app.get("/api/auth/github/callback", async (req, res, next) => {
    if (req.query.error) return redirectToLoginError(res, "github_authorization_cancelled");
    const { code, state } = req.query;
    if (typeof code !== "string" || !safeEqual(state, req.session.oauthState)) {
      return redirectToLoginError(res, "invalid_oauth_state");
    }
    try {
      const tokenResponse = await fetchImpl(new URL("/login/oauth/access_token", oauthBase), {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "User-Agent": "Reruno-GitHub-App",
        },
        body: JSON.stringify({
          client_id: config.clientId,
          client_secret: config.clientSecret,
          code,
          redirect_uri: config.callbackUrl,
          state,
        }),
      });
      if (!tokenResponse.ok) throw new Error("GitHub token exchange failed.");
      const tokenResult = await tokenResponse.json();
      if (tokenResult.error || typeof tokenResult.access_token !== "string") {
        return redirectToLoginError(res, "github_token_exchange_failed");
      }
      const user = await githubJson("/user", tokenResult.access_token);
      if (!Number.isInteger(user.id) || typeof user.login !== "string") {
        throw new Error("GitHub returned an invalid user profile.");
      }
      const pendingInstallationId = req.session.pendingInstallationId;
      req.session.regenerate((error) => {
        if (error) return next(error);
        req.session.githubToken = tokenResult.access_token;
        req.session.githubTokenExpiresAt = Number.isFinite(Number(tokenResult.expires_in))
          ? Date.now() + Number(tokenResult.expires_in) * 1000
          : null;
        req.session.githubRefreshToken = tokenResult.refresh_token ?? null;
        req.session.githubUser = {
          id: user.id,
          login: user.login,
          name: user.name,
          avatarUrl: user.avatar_url,
          htmlUrl: user.html_url,
        };
        if (pendingInstallationId) req.session.pendingInstallationId = pendingInstallationId;
        res.redirect(config.publicUrl);
      });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/auth/status", (req, res) => {
    res.json({
      authenticated: Boolean(req.session.githubToken && req.session.githubUser),
      user: req.session.githubUser ?? null,
      installationId: req.session.pendingInstallationId ?? null,
      appSlug: config.appSlug ?? "reruno",
    });
  });

  app.post("/api/auth/logout", requireAuthentication, (req, res, next) => {
    req.session.destroy((error) => {
      if (error) return next(error);
      res.clearCookie("reruno.sid", {
        httpOnly: true,
        sameSite: "lax",
        secure: config.nodeEnv === "production",
      });
      res.status(204).end();
    });
  });

  app.get("/api/quotas", requireAuthentication, async (req, res, next) => {
    if (!quotaStore) {
      return res.status(503).json({ error: "Investigation quota tracking is unavailable." });
    }
    try {
      const accessToken = await getSessionToken(req);
      const installations = await githubCollection(
        "/user/installations?per_page=100",
        "installations",
        accessToken,
      );
      const quotas = await Promise.all(installations.map(async (installation) => ({
        ...await quotaStore.getStatus(installation.id),
        account: installation.account?.login ?? "",
        accountType: installation.account?.type ?? "",
      })));
      res.json({ quotas });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/repositories", requireAuthentication, async (req, res, next) => {
    try {
      const accessToken = await getSessionToken(req);
      const installations = await githubCollection("/user/installations?per_page=100", "installations", accessToken);
      const pendingId = req.session.pendingInstallationId;
      if (pendingId && !installations.some((installation) => String(installation.id) === pendingId)) {
        return res.status(403).json({
          error: "This GitHub account cannot access the app installation. Check the selected repositories and try again.",
        });
      }
      const repositoriesByInstallation = await Promise.all(installations.map(async (installation) => {
        const repositories = await githubCollection(
          `/user/installations/${installation.id}/repositories?per_page=100`,
          "repositories",
          accessToken,
        );
        return repositories.map((repository) => ({
          id: repository.id,
          name: repository.name,
          fullName: repository.full_name,
          owner: repository.owner.login,
          private: repository.private,
          htmlUrl: repository.html_url,
          defaultBranch: repository.default_branch,
          language: repository.language,
          installationId: installation.id,
          installationAccount: installation.account?.login ?? "",
          installationAccountType: installation.account?.type ?? "",
        }));
      }));
      res.json({
        repositories: repositoriesByInstallation.flat().sort((a, b) => a.fullName.localeCompare(b.fullName)),
      });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/repositories/:owner/:repo/actions", requireAuthentication, validRepositoryParams, async (req, res, next) => {
    try {
      const data = await githubJson(
        `/repos/${encodeURIComponent(req.params.owner)}/${encodeURIComponent(req.params.repo)}/actions/runs?per_page=20`,
        await getSessionToken(req),
      );
      if (!Array.isArray(data.workflow_runs)) throw new Error("GitHub returned an unexpected workflow response.");
      res.json({
        runs: data.workflow_runs.map((run) => ({
          id: run.id,
          name: run.name,
          branch: run.head_branch,
          sha: run.head_sha,
          status: run.status,
          conclusion: run.conclusion,
          createdAt: run.created_at,
          updatedAt: run.updated_at,
          htmlUrl: run.html_url,
          runNumber: run.run_number,
        })),
      });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/repositories/:owner/:repo/runs/:runId/artifacts", requireAuthentication, validRepositoryParams, async (req, res, next) => {
    if (!/^\d+$/.test(req.params.runId)) return res.status(400).json({ error: "Invalid workflow run ID." });
    try {
      const data = await githubJson(
        `/repos/${encodeURIComponent(req.params.owner)}/${encodeURIComponent(req.params.repo)}/actions/runs/${req.params.runId}/artifacts?per_page=100`,
        await getSessionToken(req),
      );
      if (!Array.isArray(data.artifacts)) throw new Error("GitHub returned an unexpected artifact response.");
      res.json({
        artifacts: data.artifacts.map((artifact) => ({
          id: artifact.id,
          name: artifact.name,
          sizeInBytes: artifact.size_in_bytes,
          expired: artifact.expired,
          createdAt: artifact.created_at,
        })),
      });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/repositories/:owner/:repo/runs/:runId/artifacts/:artifactId/download", requireAuthentication, validRepositoryParams, async (req, res, next) => {
    if (!/^\d+$/.test(req.params.runId) || !/^\d+$/.test(req.params.artifactId)) {
      return res.status(400).json({ error: "Invalid workflow run or artifact ID." });
    }
    try {
      const data = await githubJson(
        `/repos/${encodeURIComponent(req.params.owner)}/${encodeURIComponent(req.params.repo)}/actions/runs/${req.params.runId}/artifacts?per_page=100`,
        await getSessionToken(req),
      );
      const artifact = data.artifacts?.find((item) => String(item.id) === req.params.artifactId);
      if (!artifact || artifact.expired) return res.status(404).json({ error: "This report artifact is unavailable or expired." });
      const downloadResponse = await githubRequest(
        `/repos/${encodeURIComponent(req.params.owner)}/${encodeURIComponent(req.params.repo)}/actions/artifacts/${req.params.artifactId}/zip`,
        await getSessionToken(req),
      );
      if (!downloadResponse.body) throw new Error("GitHub returned an empty artifact.");
      const filename = `${artifact.name.replace(/[^A-Za-z0-9_.-]/g, "_")}.zip`;
      res.setHeader("Content-Type", "application/zip");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      await pipeline(Readable.fromWeb(downloadResponse.body), res);
    } catch (error) {
      if (res.headersSent) return res.destroy(error);
      next(error);
    }
  });

  app.get("/api/repositories/:owner/:repo/ci-reports", requireAuthentication, validRepositoryParams, async (req, res, next) => {
    const fullName = `${req.params.owner}/${req.params.repo}`;
    try {
      const installationIds = await getVisibleRepositoryInstallations(req, fullName);
      if (!installationIds.length) return res.json({ runs: [] });
      const runs = await reportStore.listWorkflowReports({
        repositoryFullName: fullName,
        installationIds,
        limit: 20,
      });
      res.json({ runs });
    } catch (error) {
      if (!Number.isInteger(error.status) || error.status >= 500) {
        error.status = 503;
        error.publicMessage = "CI reports are temporarily unavailable.";
      }
      next(error);
    }
  });

  app.get("/api/repositories/:owner/:repo/investigations", requireAuthentication, validRepositoryParams, async (req, res, next) => {
    if (!rerunStore) {
      return res.status(503).json({ error: "Investigation reports are temporarily unavailable." });
    }
    const fullName = `${req.params.owner}/${req.params.repo}`;
    try {
      const installationIds = await getVisibleRepositoryInstallations(req, fullName);
      if (!installationIds.length) return res.json({ reports: [] });
      const reports = await rerunStore.listCampaignReports({
        repositoryFullName: fullName,
        installationIds,
        limit: 50,
      });
      res.json({ reports });
    } catch (error) {
      if (!Number.isInteger(error.status) || error.status >= 500) {
        error.status = 503;
        error.publicMessage = "Investigation reports are temporarily unavailable.";
      }
      next(error);
    }
  });

  app.post("/api/repositories/:owner/:repo/investigations/:packetId/explanation", requireAuthentication, validRepositoryParams, async (req, res, next) => {
    if (!rerunStore || !explanationStore) {
      return res.status(503).json({ error: "Local investigation explanations are unavailable." });
    }
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(req.params.packetId)) {
      return res.status(400).json({ error: "Invalid investigation packet ID." });
    }
    const fullName = `${req.params.owner}/${req.params.repo}`;
    try {
      const installationIds = await getVisibleRepositoryInstallations(req, fullName);
      if (!installationIds.length) return res.status(404).json({ error: "Investigation not found." });
      const reports = await rerunStore.listCampaignReports({
        repositoryFullName: fullName,
        installationIds,
        limit: 50,
      });
      const report = reports.find((item) => item.packetId === req.params.packetId);
      if (!report) return res.status(404).json({ error: "Investigation not found." });
      if (report.confidence !== "confirmed" && report.confidence !== "suspected") {
        return res.status(409).json({ error: "The campaign has not collected a final confidence label yet." });
      }

      const campaign = {
        testName: report.testName,
        outcome: report.outcome,
        outcomeReason: report.outcomeReason,
        confidence: report.confidence,
        suspectedCause: report.suspectedCause,
        confirmedCause: report.confirmedCause,
        validRuns: report.validRuns,
        passedRuns: report.passedRuns,
        reproducedRuns: report.reproducedRuns,
      };
      const collected = await explanationStore.collect(req.params.packetId, campaign);
      const evidenceHash = hashExplanationEvidence(collected);
      const cached = await explanationStore.getCached(req.params.packetId, evidenceHash);
      if (cached) {
        return res.json({ explanation: cached, source: "cache", evidenceHash });
      }

      let explanation;
      let source;
      let warning;
      try {
        if (!explain) throw new Error("The Gemini explanation client is not configured.");
        explanation = validateLocalExplanation(await explain({
          evidence: collected.evidence,
          evidenceIds: collected.evidenceIds,
          confidence: campaign.confidence,
        }), collected.evidenceIds, campaign.confidence);
        source = "gemini";
        await explanationStore.saveExplanation(req.params.packetId, evidenceHash, explanation);
      } catch (error) {
        logger.error(JSON.stringify({
          message: "gemini_explanation_model_unavailable",
          packetId: req.params.packetId,
          error: error.name,
        }));
        explanation = createTemplateExplanation(campaign, collected.evidenceIds);
        source = "template";
        warning = "Gemini could not produce a valid explanation; this is a deterministic template.";
      }
      res.json({
        explanation,
        source,
        ...(warning ? { warning } : {}),
        evidenceHash,
        tokenEstimate: collected.tokenEstimate,
      });
    } catch (error) {
      if (error.message === "No rerun evidence is available for this investigation.") {
        error.status = 409;
        error.publicMessage = "Rerun evidence is not available for this investigation yet.";
      } else if (!Number.isInteger(error.status) || error.status >= 500) {
        error.status = 503;
        error.publicMessage = "Investigation explanation is temporarily unavailable.";
      }
      next(error);
    }
  });

  app.post("/api/repositories/:owner/:repo/investigations/:packetId/issue", requireAuthentication, validRepositoryParams, async (req, res, next) => {
    if (!rerunStore || !explanationStore || !createInvestigationIssue) {
      return res.status(503).json({ error: "GitHub investigation issue creation is unavailable." });
    }
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(req.params.packetId)) {
      return res.status(400).json({ error: "Invalid investigation packet ID." });
    }
    const fullName = `${req.params.owner}/${req.params.repo}`;
    try {
      const installationIds = await getVisibleRepositoryInstallations(req, fullName);
      if (!installationIds.length) return res.status(404).json({ error: "Investigation not found." });
      const reports = await rerunStore.listCampaignReports({
        repositoryFullName: fullName,
        installationIds,
        limit: 50,
      });
      const report = reports.find((item) => item.packetId === req.params.packetId);
      if (!report) return res.status(404).json({ error: "Investigation not found." });
      if (report.outcome !== "flaky") {
        return res.status(409).json({ error: "A GitHub issue can only be created for a flaky investigation." });
      }

      const campaign = {
        testName: report.testName,
        outcome: report.outcome,
        outcomeReason: report.outcomeReason,
        confidence: report.confidence,
        suspectedCause: report.suspectedCause,
        confirmedCause: report.confirmedCause,
        validRuns: report.validRuns,
        passedRuns: report.passedRuns,
        reproducedRuns: report.reproducedRuns,
      };
      const collected = await explanationStore.collect(req.params.packetId, campaign);
      const evidenceHash = hashExplanationEvidence(collected);
      const cachedExplanation = await explanationStore.getCached(req.params.packetId, evidenceHash);
      if (!cachedExplanation) {
        return res.status(409).json({ error: "Generate and validate the Gemini explanation before creating its GitHub issue." });
      }
      const explanation = validateLocalExplanation(
        cachedExplanation,
        collected.evidenceIds,
        report.confidence,
      );
      const issue = await createInvestigationIssue({
        accessToken: await getSessionToken(req),
        userId: req.session.githubUser.id,
        repositoryFullName: fullName,
        report,
        explanation,
      });
      const statusCode = issue.status === "created" ? 201 : issue.status === "in_progress" ? 202 : 200;
      res.status(statusCode).json(issue);
    } catch (error) {
      if (error.message === "No rerun evidence is available for this investigation.") {
        error.status = 409;
        error.publicMessage = "Rerun evidence is not available for this investigation yet.";
      } else if (error.status === 403) {
        error.publicMessage = "GitHub denied issue creation. Confirm the app has Issues: write permission and is installed on this repository.";
      } else if (!Number.isInteger(error.status) || error.status >= 500) {
        error.status = 503;
        error.publicMessage = "GitHub issue creation is temporarily unavailable.";
      }
      next(error);
    }
  });

  app.get("/api/repositories/:owner/:repo/ci-reports/:runId/:reportId/download", requireAuthentication, validRepositoryParams, async (req, res, next) => {
    if (!/^\d+$/.test(req.params.runId) || !/^\d+$/.test(req.params.reportId)) {
      return res.status(400).json({ error: "Invalid workflow run or report ID." });
    }
    const fullName = `${req.params.owner}/${req.params.repo}`;
    try {
      const installationIds = await getVisibleRepositoryInstallations(req, fullName);
      if (!installationIds.length) {
        return res.status(404).json({ error: "The JUnit XML report was not found." });
      }
      const report = await reportStore.getXmlReport({
        repositoryFullName: fullName,
        installationIds,
        runId: req.params.runId,
        reportId: req.params.reportId,
      });
      if (!report) return res.status(404).json({ error: "The JUnit XML report was not found." });
      const fileName = report.fileName
        .replace(/\\/g, "/")
        .split("/")
        .pop()
        .replace(/[^A-Za-z0-9_.-]/g, "_") || "junit-report.xml";
      res.type("application/xml").attachment(fileName).send(report.xmlContent);
    } catch (error) {
      if (!Number.isInteger(error.status) || error.status >= 500) {
        error.status = 503;
        error.publicMessage = "CI reports are temporarily unavailable.";
      }
      next(error);
    }
  });

  app.use("/api", (_req, res) => res.status(404).json({ error: "API endpoint not found." }));
  if (config.nodeEnv === "production") {
    const distPath = fileURLToPath(new URL("../dist/", import.meta.url));
    app.use(express.static(distPath, { index: false }));
    app.get("*", (_req, res, next) => {
      res.sendFile(path.join(distPath, "index.html"), (error) => {
        if (error) next(error);
      });
    });
  }
  app.use((error, _req, res, _next) => {
    if (error.type === "entity.parse.failed") {
      return res.status(400).json({ error: "Malformed JSON request body." });
    }
    if (error.type === "entity.too.large") {
      return res.status(413).json({ error: "Request body exceeds the allowed size." });
    }
    const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 600 ? error.status : 502;
    const message = error.publicMessage ?? (status === 401
      ? "GitHub authorization expired. Sign in again."
      : status === 503
        ? "Webhook could not be handed to the backend for processing. The delivery was not accepted."
      : status === 403
        ? error.message
        : status === 404
          ? "The requested GitHub resource was not found."
            : "Could not load data from GitHub. Please try again.");
    res.status(status).json({ error: message });
  });

  return app;
}
