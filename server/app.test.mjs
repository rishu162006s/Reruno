import assert from "node:assert/strict";
import { test } from "node:test";
import supertest from "supertest";
import { createApp } from "./app.mjs";

const config = {
  clientId: "test-client",
  clientSecret: "test-secret",
  sessionSecret: "test-session-secret-that-is-long-enough",
  publicUrl: "http://localhost:5173",
  callbackUrl: "http://localhost:5173/api/auth/github/callback",
  apiBase: "https://api.github.test",
  oauthBase: "https://github.test",
  appSlug: "reruno-test",
  nodeEnv: "test",
};

function jsonResponse(body, options = {}) {
  return new Response(JSON.stringify(body), {
    status: options.status ?? 200,
    headers: {
      "Content-Type": "application/json",
      ...(options.headers ?? {}),
    },
  });
}

function binaryParser(response, callback) {
  response.setEncoding("binary");
  let data = "";
  response.on("data", (chunk) => { data += chunk; });
  response.on("end", () => callback(null, Buffer.from(data, "binary")));
}

function makeFetch() {
  const requests = [];
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(input);
    requests.push({ url, init });
    if (url.hostname === "github.test" && url.pathname === "/login/oauth/access_token") {
      return jsonResponse({ access_token: "server-only-token", token_type: "bearer" });
    }
    if (url.pathname === "/user") {
      assert.equal(init.headers.Authorization, "Bearer server-only-token");
      return jsonResponse({
        id: 33,
        login: "rishu162006s",
        name: "Rishu",
        avatar_url: "https://avatars.github.test/33",
        html_url: "https://github.test/rishu162006s",
      });
    }
    if (url.pathname === "/user/installations" && url.searchParams.get("page") === "2") {
      return jsonResponse({
        installations: [{ id: 8, account: { login: "acme", type: "Organization" } }],
      });
    }
    if (url.pathname === "/user/installations") {
      return jsonResponse({
        installations: [{ id: 7, account: { login: "rishu162006s", type: "User" } }],
      }, {
        headers: { Link: '<https://api.github.test/user/installations?per_page=100&page=2>; rel="next"' },
      });
    }
    if (url.pathname === "/user/installations/7/repositories" && url.searchParams.get("page") === "2") {
      return jsonResponse({
        repositories: [{
          id: 92,
          name: "reruno-dashboard",
          full_name: "rishu162006s/reruno-dashboard",
          owner: { login: "rishu162006s" },
          private: false,
          html_url: "https://github.test/rishu162006s/reruno-dashboard",
          default_branch: "main",
          language: "TypeScript",
        }],
      });
    }
    if (url.pathname === "/user/installations/7/repositories") {
      return jsonResponse({
        repositories: [{
          id: 91,
          name: "reruno",
          full_name: "rishu162006s/reruno",
          owner: { login: "rishu162006s" },
          private: true,
          html_url: "https://github.test/rishu162006s/reruno",
          default_branch: "main",
          language: "TypeScript",
        }],
      }, {
        headers: { Link: '<https://api.github.test/user/installations/7/repositories?per_page=100&page=2>; rel="next"' },
      });
    }
    if (url.pathname === "/user/installations/8/repositories") {
      return jsonResponse({
        repositories: [{
          id: 93,
          name: "service",
          full_name: "acme/service",
          owner: { login: "acme" },
          private: true,
          html_url: "https://github.test/acme/service",
          default_branch: "develop",
          language: "Java",
        }],
      });
    }
    if (url.pathname === "/repos/rishu162006s/reruno/actions/runs") {
      return jsonResponse({
        workflow_runs: [{
          id: 12,
          name: "CI",
          head_branch: "main",
          head_sha: "abcdef123456",
          status: "completed",
          conclusion: "success",
          created_at: "2026-12-16T10:00:00Z",
          updated_at: "2026-12-16T10:01:00Z",
          html_url: "https://github.test/rishu162006s/reruno/actions/runs/12",
          run_number: 4,
        }],
      });
    }
    if (url.pathname === "/repos/rishu162006s/reruno/actions/runs/12/artifacts") {
      return jsonResponse({
        artifacts: [{ id: 19, name: "junit-results", size_in_bytes: 4096, expired: false, created_at: "2026-12-16T10:01:00Z" }],
      });
    }
    if (url.pathname === "/repos/rishu162006s/reruno/actions/artifacts/19/zip") {
      return new Response(Buffer.from("test zip artifact"), {
        status: 200,
        headers: { "Content-Type": "application/zip" },
      });
    }
    throw new Error(`Unexpected GitHub request: ${url}`);
  };
  return { fetchImpl, requests };
}

test("OAuth sign-in exposes installed repositories, Actions, and report artifact downloads", async () => {
  const { fetchImpl, requests } = makeFetch();
  const agent = supertest.agent(createApp({ config, fetchImpl }));

  const initialStatus = await agent.get("/api/auth/status").expect(200);
  assert.equal(initialStatus.body.authenticated, false);

  const authorize = await agent.get("/api/auth/github").expect(302);
  const authorizeUrl = new URL(authorize.headers.location);
  assert.equal(authorizeUrl.origin, "https://github.test");
  assert.equal(authorizeUrl.pathname, "/login/oauth/authorize");
  assert.equal(authorizeUrl.searchParams.get("client_id"), config.clientId);
  assert.equal(authorizeUrl.searchParams.get("redirect_uri"), config.callbackUrl);
  assert.match(authorizeUrl.searchParams.get("state"), /^[a-f0-9]{64}$/);

  await agent.get("/api/auth/github/callback")
    .query({ code: "mock-code", state: authorizeUrl.searchParams.get("state") })
    .expect(302)
    .expect("Location", config.publicUrl);

  const authenticatedStatus = await agent.get("/api/auth/status").expect(200);
  assert.equal(authenticatedStatus.body.user.login, "rishu162006s");
  assert.equal(authenticatedStatus.body.appSlug, "reruno-test");
  assert.equal(JSON.stringify(authenticatedStatus.body).includes("server-only-token"), false);

  const repositories = await agent.get("/api/repositories").expect(200);
  assert.equal(repositories.body.repositories.length, 3);
  assert.equal(repositories.body.repositories[0].fullName, "acme/service");
  const personalRepo = repositories.body.repositories.find((repo) => repo.fullName === "rishu162006s/reruno");
  assert.equal(personalRepo.installationId, 7);
  assert.equal(personalRepo.installationAccount, "rishu162006s");
  assert.equal(repositories.body.repositories[2].fullName, "rishu162006s/reruno-dashboard");

  const runs = await agent.get("/api/repositories/rishu162006s/reruno/actions").expect(200);
  assert.equal(runs.body.runs[0].conclusion, "success");

  const artifacts = await agent.get("/api/repositories/rishu162006s/reruno/runs/12/artifacts").expect(200);
  assert.equal(artifacts.body.artifacts[0].name, "junit-results");

  const download = await agent.get("/api/repositories/rishu162006s/reruno/runs/12/artifacts/19/download")
    .buffer(true)
    .parse(binaryParser)
    .expect(200);
  assert.equal(download.headers["content-type"], "application/zip");
  assert.match(download.headers["content-disposition"], /junit-results\.zip/);
  assert.equal(download.body.toString(), "test zip artifact");

  await agent.post("/api/auth/logout").expect(204);
  await agent.get("/api/repositories").expect(401);
  assert.ok(requests.some(({ url }) => url.pathname === "/login/oauth/access_token"));
});

test("OAuth rejects missing or mismatched state without exchanging the code", async () => {
  let tokenExchangeCalled = false;
  const fetchImpl = async (input) => {
    const url = new URL(input);
    if (url.pathname === "/login/oauth/access_token") tokenExchangeCalled = true;
    throw new Error(`Unexpected request: ${url}`);
  };
  const agent = supertest.agent(createApp({ config, fetchImpl }));
  await agent.get("/api/auth/github").expect(302);

  const response = await agent.get("/api/auth/github/callback")
    .query({ code: "mock-code", state: "not-the-session-state" })
    .expect(302);
  assert.equal(new URL(response.headers.location).searchParams.get("authError"), "invalid_oauth_state");
  assert.equal(tokenExchangeCalled, false);
  await agent.get("/api/repositories").expect(401);
});

test("GitHub setup callback validates installation IDs and continues through OAuth", async () => {
  const { fetchImpl } = makeFetch();
  const agent = supertest.agent(createApp({ config, fetchImpl }));
  await agent.get("/api/github/setup").query({ installation_id: "7", setup_action: "install" }).expect(302).expect("Location", "/api/auth/github");
  const authorize = await agent.get("/api/auth/github").expect(302);
  const authorizeUrl = new URL(authorize.headers.location);
  await agent.get("/api/auth/github/callback")
    .query({ code: "mock-code", state: authorizeUrl.searchParams.get("state") })
    .expect(302);
  const repositories = await agent.get("/api/repositories").expect(200);
  assert.equal(repositories.body.repositories.find((repo) => repo.fullName === "rishu162006s/reruno").installationId, 7);
  await agent.get("/api/github/setup").query({ installation_id: "bad" }).expect(400);
});

test("expired GitHub user tokens are refreshed server-side before reading repositories", async () => {
  let refreshed = false;
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(input);
    if (url.pathname === "/login/oauth/access_token") {
      const body = JSON.parse(init.body);
      if (body.grant_type === "refresh_token") {
        refreshed = true;
        return jsonResponse({
          access_token: "fresh-token",
          refresh_token: "rotated-refresh-token",
          expires_in: 3600,
        });
      }
      return jsonResponse({
        access_token: "expired-token",
        refresh_token: "refresh-token",
        expires_in: 0,
      });
    }
    if (url.pathname === "/user") return jsonResponse({ id: 33, login: "rishu162006s" });
    if (url.pathname === "/user/installations") {
      assert.equal(init.headers.Authorization, "Bearer fresh-token");
      return jsonResponse({ installations: [] });
    }
    throw new Error(`Unexpected GitHub request: ${url}`);
  };
  const agent = supertest.agent(createApp({ config, fetchImpl }));
  const authorize = await agent.get("/api/auth/github").expect(302);
  const state = new URL(authorize.headers.location).searchParams.get("state");
  await agent.get("/api/auth/github/callback").query({ code: "mock-code", state }).expect(302);
  const repositories = await agent.get("/api/repositories").expect(200);
  assert.deepEqual(repositories.body.repositories, []);
  assert.equal(refreshed, true);
});

test("production refuses to start without a shared session store", () => {
  const productionConfig = {
    ...config,
    publicUrl: "https://reruno.example",
    callbackUrl: "https://reruno.example/api/auth/github/callback",
    nodeEnv: "production",
  };
  assert.throws(() => createApp({ config: productionConfig }), /shared Redis session store/);
});
