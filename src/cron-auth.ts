import type { Env } from "./env";
import { claimStoredText } from "./state-store";

const enc = new TextEncoder();

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmacHex(keyStr: string, msg: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(keyStr), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toHex(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
}

function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let m = 0;
  for (let i = 0; i < a.length; i++) m |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return m === 0;
}

export const PULSE_EDGE = {
  edgeId: "cron->pulse",
  prefix: "X-Pulse",
  kid: "cron-pulse-v1",
  windowMs: 120_000,
};

export type CronAuth = "ok" | "no-secret" | "denied";

/** 测试与本地 scheduled 调试用：按与 cron-center 相同的规则给请求加签。 */
export async function signPulseCronHeaders(
  secret: string,
  pathname: string,
  at = Date.now(),
): Promise<Record<string, string>> {
  const ts = String(at);
  const nonce = crypto.randomUUID();
  const canonical = `${ts}\n${nonce}\nGET\n${pathname}`;
  const subKey = await hmacHex(secret, `${PULSE_EDGE.edgeId}:v1`);
  const sig = await hmacHex(subKey, canonical);
  return {
    [`${PULSE_EDGE.prefix}-Ts`]: ts,
    [`${PULSE_EDGE.prefix}-Nonce`]: nonce,
    [`${PULSE_EDGE.prefix}-Sig`]: sig,
    [`${PULSE_EDGE.prefix}-Kid`]: PULSE_EDGE.kid,
  };
}

/**
 * 只认 HMAC：Ts / Nonce / Sig / Kid，时间窗 120 秒。
 * 不接受 API_TOKEN、UA、静态 CRON_SECRET。
 */
export async function authorizeCron(request: Request, env: Env): Promise<CronAuth> {
  const root = (env.INTERNAL_ROOT_SECRET || "").trim();
  if (!root) return "no-secret";

  const h = (name: string) => request.headers.get(`${PULSE_EDGE.prefix}-${name}`) || "";
  const ts = h("Ts");
  const nonce = h("Nonce");
  const sig = h("Sig");
  const kid = h("Kid");
  if (!ts || !nonce || !sig) return "denied";
  if (!timingSafeEqualStr(kid, PULSE_EDGE.kid)) return "denied";

  const tsNum = Number(ts);
  if (!Number.isFinite(tsNum) || Math.abs(Date.now() - tsNum) > PULSE_EDGE.windowMs) return "denied";

  const url = new URL(request.url);
  const canonical = `${ts}\n${nonce}\n${request.method.toUpperCase()}\n${url.pathname}`;
  const subKey = await hmacHex(root, `${PULSE_EDGE.edgeId}:v1`);
  const expected = await hmacHex(subKey, canonical);
  if (!timingSafeEqualStr(sig, expected)) return "denied";

  // 窗口内防重放：用 Durable Object 原子 claim；claim 不到（已存在）即重放。没有持久存储时 claim 返回 true，不挡 tick。
  if (nonce) {
    const key = `sig:nonce:${PULSE_EDGE.edgeId}:${nonce}`;
    const claimed = await claimStoredText(env, key, "1", Math.ceil(PULSE_EDGE.windowMs / 1000) + 5);
    if (!claimed) return "denied";
  }

  return "ok";
}
