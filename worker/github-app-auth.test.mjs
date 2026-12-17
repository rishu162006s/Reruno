import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import { createAppJwt, getInstallationToken } from "./github-app-auth.mjs";

function createTestKeyPair() {
  const keyPair = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return keyPair;
}

function decodeJwt(jwt) {
  const [encodedHeader, encodedPayload, encodedSignature] = jwt.split(".");
  return {
    header: JSON.parse(Buffer.from(encodedHeader, "base64url").toString("utf8")),
    payload: JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8")),
    signingInput: `${encodedHeader}.${encodedPayload}`,
    signature: Buffer.from(encodedSignature, "base64url"),
  };
}

test("GitHub App JWT uses RS256 and short-lived App ID claims", () => {
  const { privateKey, publicKey } = createTestKeyPair();
  const now = Date.UTC(2026, 11, 17, 10, 0, 0);
  const jwt = createAppJwt({ appId: "123456", privateKey, now });
  const decoded = decodeJwt(jwt);
  const valid = crypto.verify(
    "RSA-SHA256",
    Buffer.from(decoded.signingInput),
    publicKey,
    decoded.signature,
  );

  assert.deepEqual(decoded.header, { alg: "RS256", typ: "JWT" });
  assert.deepEqual(decoded.payload, {
    iat: Math.floor(now / 1000) - 60,
    exp: Math.floor(now / 1000) + 9 * 60,
    iss: "123456",
  });
  assert.equal(valid, true);
});

test("installation JWT exchange caches the token until shortly before its expiry", async () => {
  const { privateKey, publicKey } = createTestKeyPair();
  const now = Date.UTC(2026, 11, 17, 10, 0, 0);
  const cache = new Map();
  const writes = [];
  const redisClient = {
    async get(key) {
      return cache.get(key) ?? null;
    },
    async set(key, value, options) {
      cache.set(key, value);
      writes.push({ key, value, options });
      return "OK";
    },
  };
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return new Response(JSON.stringify({
      token: "ghs-installation-token",
      expires_at: new Date(now + 60 * 60 * 1000).toISOString(),
    }), { status: 201, headers: { "Content-Type": "application/json" } });
  };

  const first = await getInstallationToken({
    installationId: 456,
    appId: "123456",
    privateKey,
    redisClient,
    fetchImpl,
    apiBase: "https://api.github.test",
    now,
  });
  const second = await getInstallationToken({
    installationId: 456,
    appId: "123456",
    privateKey,
    redisClient,
    fetchImpl,
    apiBase: "https://api.github.test",
    now,
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.href, "https://api.github.test/app/installations/456/access_tokens");
  assert.equal(calls[0].options.method, "POST");
  assert.match(calls[0].options.headers.Authorization, /^Bearer /);
  const jwt = calls[0].options.headers.Authorization.slice("Bearer ".length);
  const decoded = decodeJwt(jwt);
  assert.equal(crypto.verify("RSA-SHA256", Buffer.from(decoded.signingInput), publicKey, decoded.signature), true);
  assert.deepEqual(first, {
    token: "ghs-installation-token",
    expiresAt: new Date(now + 60 * 60 * 1000).toISOString(),
    cached: false,
  });
  assert.deepEqual(second, {
    token: "ghs-installation-token",
    expiresAt: null,
    cached: true,
  });
  assert.deepEqual(writes, [{
    key: "github:installation-token:123456:456",
    value: "ghs-installation-token",
    options: { EX: 3540 },
  }]);
});

test("invalid GitHub installation responses are not cached", async () => {
  const { privateKey } = createTestKeyPair();
  let writes = 0;
  const redisClient = {
    async get() { return null; },
    async set() { writes += 1; },
  };
  const fetchImpl = async () => new Response(JSON.stringify({ token: "token-without-expiry" }), {
    status: 201,
    headers: { "Content-Type": "application/json" },
  });

  await assert.rejects(getInstallationToken({
    installationId: 456,
    appId: "123456",
    privateKey,
    redisClient,
    fetchImpl,
    now: Date.UTC(2026, 11, 17, 10, 0, 0),
  }), /invalid installation token response/);
  assert.equal(writes, 0);
});
