import crypto from "node:crypto";

const API_VERSION = "2022-11-28";
const tokenRequests = new Map();

function base64Url(value) {
  return Buffer.from(value).toString("base64url");
}

function currentTime(now) {
  return typeof now === "function" ? now() : now;
}

export function createAppJwt({ appId, privateKey, now = Date.now() }) {
  if (typeof appId !== "string" || !/^\d+$/.test(appId)) {
    throw new Error("GITHUB_APP_ID must be a numeric GitHub App ID.");
  }
  if (typeof privateKey !== "string" || !privateKey.includes("PRIVATE KEY")) {
    throw new Error("A valid GitHub App private key is required.");
  }
  const nowSeconds = Math.floor(currentTime(now) / 1000);
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64Url(JSON.stringify({
    iat: nowSeconds - 60,
    exp: nowSeconds + 9 * 60,
    iss: appId,
  }));
  const signingInput = `${header}.${payload}`;
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(privateKey).toString("base64url");
  return `${signingInput}.${signature}`;
}

async function requestAndCacheToken({
  installationId,
  appId,
  privateKey,
  redisClient,
  fetchImpl,
  apiBase,
  now,
  cacheKey,
}) {
  const appJwt = createAppJwt({ appId, privateKey, now });
  const response = await fetchImpl(
    new URL(`/app/installations/${installationId}/access_tokens`, apiBase),
    {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${appJwt}`,
        "X-GitHub-Api-Version": API_VERSION,
        "User-Agent": "Reruno-GitHub-App",
      },
    },
  );
  if (!response.ok) {
    const error = new Error(`GitHub installation token request returned ${response.status}.`);
    error.status = response.status;
    throw error;
  }

  const result = await response.json();
  const expiresAt = Date.parse(result?.expires_at);
  if (typeof result?.token !== "string" || !result.token ||
      !Number.isFinite(expiresAt) || expiresAt <= currentTime(now)) {
    throw new Error("GitHub returned an invalid installation token response.");
  }
  const ttlSeconds = Math.min(3600, Math.floor((expiresAt - currentTime(now)) / 1000)) - 60;
  if (ttlSeconds <= 0) {
    throw new Error("GitHub returned an installation token that expires too soon to cache.");
  }
  await redisClient.set(cacheKey, result.token, { EX: ttlSeconds });
  return { token: result.token, expiresAt: new Date(expiresAt).toISOString(), cached: false };
}

export async function getInstallationToken({
  installationId,
  appId,
  privateKey,
  redisClient,
  fetchImpl = globalThis.fetch,
  apiBase = "https://api.github.com",
  now = Date.now(),
}) {
  if (!Number.isSafeInteger(installationId) || installationId <= 0) {
    throw new Error("A valid GitHub installation ID is required.");
  }
  if (!redisClient || typeof redisClient.get !== "function" || typeof redisClient.set !== "function") {
    throw new Error("Redis is required to cache GitHub installation tokens.");
  }
  const cacheKey = `github:installation-token:${appId}:${installationId}`;
  const cachedToken = await redisClient.get(cacheKey);
  if (cachedToken) return { token: cachedToken, expiresAt: null, cached: true };

  const requestKey = `${apiBase}:${appId}:${installationId}`;
  const pendingRequest = tokenRequests.get(requestKey);
  if (pendingRequest) return pendingRequest;

  const request = requestAndCacheToken({
    installationId,
    appId,
    privateKey,
    redisClient,
    fetchImpl,
    apiBase,
    now,
    cacheKey,
  });
  tokenRequests.set(requestKey, request);
  try {
    return await request;
  } finally {
    if (tokenRequests.get(requestKey) === request) tokenRequests.delete(requestKey);
  }
}
