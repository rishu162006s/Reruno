import crypto from "node:crypto";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import express from "express";
import session from "express-session";

const API_VERSION = "2022-11-28";

function requireConfig(config) {
  const required = ["clientId", "clientSecret", "sessionSecret", "publicUrl", "callbackUrl"];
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

function safeEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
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

export function createApp({ config, fetchImpl = globalThis.fetch, sessionStore }) {
  requireConfig(config);
  if (config.nodeEnv === "production" && !sessionStore) {
    throw new Error("A shared Redis session store is required in production.");
  }
  const app = express();
  const apiBase = config.apiBase ?? "https://api.github.com";
  const oauthBase = config.oauthBase ?? "https://github.com";

  if (config.nodeEnv === "production") app.set("trust proxy", 1);
  app.use(express.json({ limit: "32kb" }));
  app.use(session({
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
  }));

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
    const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 600 ? error.status : 502;
    const message = status === 401
      ? "GitHub authorization expired. Sign in again."
      : status === 403
        ? error.message
        : status === 404
          ? "The requested GitHub resource was not found."
          : "Could not load data from GitHub. Please try again.";
    res.status(status).json({ error: message });
  });

  return app;
}
