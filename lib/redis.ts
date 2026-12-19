import { Redis } from "@upstash/redis";

let redisClient: ReturnType<typeof Redis.fromEnv> | undefined;

/** Return the shared Upstash REST client for server-side application code. */
export function getRedisClient(): ReturnType<typeof Redis.fromEnv> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;

  if (!url || !token) {
    throw new Error(
      "UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN are required to use Upstash Redis.",
    );
  }

  redisClient ??= new Redis({ url, token });
  return redisClient;
}
