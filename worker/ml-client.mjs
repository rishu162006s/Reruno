import { z } from "zod";

const predictionSchema = z.object({
  packet_id: z.string().uuid(),
  probability: z.number().finite().min(0).max(1),
  model_version: z.string().min(1),
}).strict();

export async function requestFlakyPrediction({
  packet,
  apiUrl = "https://flaky-test-api.onrender.com",
  apiKey,
  fetchImpl = globalThis.fetch,
  timeoutMs = 30_000,
}) {
  if (typeof apiKey !== "string" || apiKey.length < 32) {
    throw new Error("MODEL_API_KEY must be configured with at least 32 characters.");
  }
  let endpoint;
  try {
    endpoint = new URL("/predict", apiUrl);
  } catch {
    throw new Error("ML_MODEL_API_URL must be a valid URL.");
  }
  if (endpoint.protocol !== "https:" &&
      !["localhost", "127.0.0.1", "::1"].includes(endpoint.hostname)) {
    throw new Error("ML_MODEL_API_URL must use HTTPS outside local development.");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error("ML_API_TIMEOUT_MS must be a positive integer.");
  }

  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-API-Key": apiKey,
    },
    body: JSON.stringify(packet),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`ML prediction API returned HTTP ${response.status}.`);
  }

  let body;
  try {
    body = await response.json();
  } catch {
    throw new Error("ML prediction API returned invalid JSON.");
  }
  const prediction = predictionSchema.parse(body);
  if (prediction.packet_id !== packet.packet_id) {
    throw new Error("ML prediction API returned a packet ID that does not match the request.");
  }
  return prediction;
}
