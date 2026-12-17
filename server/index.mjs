import "dotenv/config";
import { createApp } from "./app.mjs";

const config = {
  clientId: process.env.GITHUB_CLIENT_ID,
  clientSecret: process.env.GITHUB_CLIENT_SECRET,
  appSlug: process.env.GITHUB_APP_SLUG ?? "reruno",
  sessionSecret: process.env.SESSION_SECRET,
  publicUrl: process.env.PUBLIC_APP_URL ?? "http://localhost:5173",
  callbackUrl: process.env.GITHUB_CALLBACK_URL ?? `${process.env.PUBLIC_APP_URL ?? "http://localhost:5173"}/api/auth/github/callback`,
  apiBase: process.env.GITHUB_API_URL,
  oauthBase: process.env.GITHUB_OAUTH_URL,
  nodeEnv: process.env.NODE_ENV ?? "development",
};

let redisClient;
let sessionStore;
if (config.nodeEnv === "production") {
  if (!process.env.REDIS_URL) {
    throw new Error("REDIS_URL is required in production for shared OAuth sessions.");
  }
  const [{ createClient }, { RedisStore }] = await Promise.all([
    import("redis"),
    import("connect-redis"),
  ]);
  redisClient = createClient({ url: process.env.REDIS_URL });
  redisClient.on("error", (error) => console.error("OAuth session Redis error:", error.message));
  await redisClient.connect();
  sessionStore = new RedisStore({ client: redisClient, prefix: "reruno:sessions:" });
}

const app = createApp({ config, sessionStore });
const port = Number(process.env.API_PORT ?? 3001);

const server = app.listen(port, () => {
  console.log(`Reruno API listening on http://localhost:${port}`);
});

async function shutdown() {
  server.close();
  if (redisClient?.isOpen) await redisClient.quit();
}

process.once("SIGINT", () => { void shutdown(); });
process.once("SIGTERM", () => { void shutdown(); });
