import type { Env } from "./env";

const APP_STATE_OBJECT_NAME = "globalpulse-state";

// 状态只存 Durable Object（APP_STATE_DO）。曾经的 APP_KV 只是 DO 的冗余镜像，
// 账号 KV 超额后去掉，DO 本就是权威存储且支持 TTL / 原子 claim。

export async function getStoredText(env: Env, key: string): Promise<string | null> {
  return readFromDurableObject(env, key);
}

export async function putStoredText(env: Env, key: string, value: string, ttlSeconds?: number): Promise<void> {
  await writeToDurableObject(env, key, value, ttlSeconds);
}

/**
 * Atomically claim a key (put-if-absent). Returns true only for the first claimant.
 * Uses the Durable Object for correctness under concurrent cron ticks.
 */
export async function claimStoredText(env: Env, key: string, value: string, ttlSeconds?: number): Promise<boolean> {
  const doClaimed = await claimInDurableObject(env, key, value, ttlSeconds);
  if (doClaimed !== null) {
    return doClaimed;
  }
  // No durable storage available — cannot dedupe safely, so allow the operation.
  return true;
}

export async function deleteStoredText(env: Env, key: string): Promise<void> {
  await deleteFromDurableObject(env, key);
}

async function claimInDurableObject(
  env: Env,
  key: string,
  value: string,
  ttlSeconds?: number,
): Promise<boolean | null> {
  if (!env.APP_STATE_DO) {
    return null;
  }

  try {
    const response = await fetchFromStateObject(env, "/claim", { key, value, ttlSeconds });
    if (!response.ok) {
      return null;
    }
    const body = await response.json().catch(() => undefined) as unknown;
    if (!isRecord(body) || typeof body.claimed !== "boolean") {
      return null;
    }
    return body.claimed;
  } catch (error) {
    console.warn("Durable Object claim failed", { key, error: normalizeError(error) });
    return null;
  }
}

export async function getStoredJson<T>(env: Env, key: string): Promise<T | undefined> {
  const text = await getStoredText(env, key);

  if (text === null) {
    return undefined;
  }

  try {
    return JSON.parse(text) as T;
  } catch (error) {
    console.warn("Stored JSON parse failed", { key, error: normalizeError(error) });
    return undefined;
  }
}

export async function putStoredJson(env: Env, key: string, value: unknown, ttlSeconds?: number): Promise<void> {
  await putStoredText(env, key, JSON.stringify(value), ttlSeconds);
}

async function readFromDurableObject(env: Env, key: string): Promise<string | null> {
  if (!env.APP_STATE_DO) {
    return null;
  }

  try {
    const response = await fetchFromStateObject(env, "/get", { key });

    if (!response.ok) {
      return null;
    }

    const body = await response.json().catch(() => undefined) as unknown;

    if (!isRecord(body)) {
      return null;
    }

    const value = body.value;
    return typeof value === "string" ? value : null;
  } catch (error) {
    console.warn("Durable Object get failed", { key, error: normalizeError(error) });
    return null;
  }
}

async function writeToDurableObject(env: Env, key: string, value: string, ttlSeconds?: number): Promise<boolean> {
  if (!env.APP_STATE_DO) {
    return false;
  }

  try {
    await fetchFromStateObject(env, "/put", { key, value, ttlSeconds });
    return true;
  } catch (error) {
    console.warn("Durable Object put failed", { key, error: normalizeError(error) });
    return false;
  }
}

async function deleteFromDurableObject(env: Env, key: string): Promise<boolean> {
  if (!env.APP_STATE_DO) {
    return false;
  }

  try {
    await fetchFromStateObject(env, "/delete", { key });
    return true;
  } catch (error) {
    console.warn("Durable Object delete failed", { key, error: normalizeError(error) });
    return false;
  }
}

async function fetchFromStateObject(env: Env, pathname: string, body: unknown): Promise<Response> {
  if (!env.APP_STATE_DO) {
    throw new Error("APP_STATE_DO is not configured");
  }

  const stub = env.APP_STATE_DO.getByName(APP_STATE_OBJECT_NAME);
  return stub.fetch(`https://state${pathname}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

/** Prefer non-empty KV fields, keep Durable Object secrets that KV never received. */
export function mergeSettingsTexts(kvValue: string | null, durableValue: string | null): string | null {
  if (!kvValue) {
    return durableValue;
  }
  if (!durableValue) {
    return kvValue;
  }

  try {
    const kv = JSON.parse(kvValue) as unknown;
    const durable = JSON.parse(durableValue) as unknown;
    if (!isRecord(kv) || !isRecord(durable)) {
      return kvValue;
    }

    const merged: Record<string, unknown> = {
      ...durable,
      ...kv,
      providerSettings: mergeProviderSettingMaps(
        isRecord(durable.providerSettings) ? durable.providerSettings : {},
        isRecord(kv.providerSettings) ? kv.providerSettings : {},
      ),
      emailRecipients: pickRicherArray(kv.emailRecipients, durable.emailRecipients),
      schedules: pickRicherArray(kv.schedules, durable.schedules),
    };

    if (
      kv.appName === "GlobalPulse"
      && typeof durable.appName === "string"
      && durable.appName.trim()
      && durable.appName !== "GlobalPulse"
    ) {
      merged.appName = durable.appName;
    }

    return JSON.stringify(merged);
  } catch {
    return kvValue;
  }
}

function mergeProviderSettingMaps(
  durableSettings: Record<string, unknown>,
  kvSettings: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...durableSettings };

  for (const [key, value] of Object.entries(kvSettings)) {
    if (typeof value === "string") {
      if (value.trim()) {
        merged[key] = value;
      }
      continue;
    }
    if (value !== undefined && value !== null) {
      merged[key] = value;
    }
  }

  return merged;
}

function pickRicherArray(primary: unknown, fallback: unknown): unknown {
  if (Array.isArray(primary) && primary.length > 0) {
    return primary;
  }
  if (Array.isArray(fallback) && fallback.length > 0) {
    return fallback;
  }
  if (Array.isArray(primary)) {
    return primary;
  }
  if (Array.isArray(fallback)) {
    return fallback;
  }
  return primary ?? fallback ?? [];
}

function normalizeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
