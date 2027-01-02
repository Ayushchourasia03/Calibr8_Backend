function readInteger(env, name, fallback, min = 1) {
  const raw = String(env[name] ?? "").trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${name} must be an integer.`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min) {
    throw new Error(`${name} must be at least ${min}.`);
  }
  return value;
}

export function readAnanyaAiConfig(env = process.env) {
  const timeZone = String(env.APP_TIMEZONE || "Asia/Kolkata").trim();
  try {
    new Intl.DateTimeFormat("en", { timeZone }).format(new Date(0));
  } catch {
    throw new Error("APP_TIMEZONE must be a valid IANA timezone.");
  }

  return Object.freeze({
    providerName: String(env.AI_PROVIDER_NAME || "").trim(),
    baseUrl: String(env.AI_BASE_URL || "").trim().replace(/\/+$/, ""),
    apiKey: String(env.AI_API_KEY || "").trim(),
    model: String(env.AI_MODEL || "").trim(),
    timeoutMs: readInteger(env, "AI_TIMEOUT_MS", 10_000),
    maxCandidates: readInteger(env, "AI_MAX_CANDIDATES", 10),
    dailyCallLimit: readInteger(env, "AI_DAILY_CALL_LIMIT", 500, 0),
    // One learner needs one pick a day (at most 2 calls); the rest is for retries.
    userDailyCallLimit: readInteger(env, "AI_USER_DAILY_CALL_LIMIT", 6, 0),
    timeZone,
  });
}

export const ananyaAiConfig = readAnanyaAiConfig();
