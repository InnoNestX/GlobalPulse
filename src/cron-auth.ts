import type { Env } from "./env";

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

const PULSE_EDGE = {
  edgeId: "cron->pulse",
  prefix: "X-Pulse",
  windowMs: 120_000,
};

/**
 * 校验 cron-center 打过来的内部 tick。优先 HMAC，其次静态 CRON_SECRET，最后 UA 兜底。
 * 不接受 API_TOKEN：那是对外 API 的凭证，不能当 cron 入口。
 */
export async function authorizeCron(request: Request, env: Env): Promise<boolean> {
  const root = (env.INTERNAL_ROOT_SECRET || "").trim();
  if (root && request.headers.get("X-Pulse-Sig")) {
    const h = (name: string) => request.headers.get(`${PULSE_EDGE.prefix}-${name}`) || "";
    const ts = h("Ts");
    const nonce = h("Nonce");
    const sig = h("Sig");
    if (ts && nonce && sig) {
      const tsNum = Number(ts);
      if (Number.isFinite(tsNum) && Math.abs(Date.now() - tsNum) <= PULSE_EDGE.windowMs) {
        const url = new URL(request.url);
        const canonical = `${ts}\n${nonce}\n${request.method.toUpperCase()}\n${url.pathname}`;
        const subKey = await hmacHex(root, `${PULSE_EDGE.edgeId}:v1`);
        const expected = await hmacHex(subKey, canonical);
        if (timingSafeEqualStr(sig, expected)) return true;
      }
    }
  }

  const secret = (env.CRON_SECRET || "").trim();
  if (secret) {
    const bearer = request.headers.get("authorization") || "";
    const header = request.headers.get("x-cron-secret") || "";
    return timingSafeEqualStr(bearer, `Bearer ${secret}`) || timingSafeEqualStr(header, secret);
  }

  return (request.headers.get("user-agent") || "") === "cron-center";
}
