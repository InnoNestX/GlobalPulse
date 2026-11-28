import type { Env } from "./env";
import { appendLog, getLogs, getSettings, mergeProviderSettings, normalizeSettings, saveSettings, type AppSettings } from "./config";
import { forceChineseSettings } from "./i18n-force-zh";
import { renderAdminUiWithIntelEnhancements } from "./admin-intel-enhance";
import { getMarketDataProviderSettings, saveMarketDataProviderSettings } from "./market-data-settings";
import { DEFAULT_GLOBALPULSE_LOGO_SRC } from "./providers/email-logo";
import { createDeliveryEnv, sendIncomingMessage } from "./delivery";
import { normalizeCloudflareEvent, normalizeGitHubActionsEvent } from "./events";
import { getProvider, getProviderStatus } from "./providers";
import { createHealthPayload } from "./health";
import { createDiagnosticsPayload } from "./diagnostics";
import { TEMPLATE_PRESETS } from "./template-presets";
import { MODEL_PRESETS } from "./ai-models";
import { HttpError, coerceProviderName, type IncomingMessageBody, normalizeMessage } from "./messages";
import { createSchedulePreview } from "./preview";
import { runSchedule, runScheduleById } from "./scheduler";
import { getLocalTimeParts } from "./time";
import { getLatestContinuityDelta, getPulseSnapshot } from "./continuity";
import { createDefaultAutopilotSettings, runAutopilotRadar } from "./autopilot";
import { listResearchRuns } from "./research/persistence/query";
import { bootstrapTelegramBot, handleTelegramWebhook, verifyTelegramCommands } from "./telegram";
import { authorizeCron } from "./cron-auth";
import { runPulseCronTick } from "./cron-tick";

const jsonHeaders = {
  "Content-Type": "application/json; charset=utf-8",
};

export async function handleRequest(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "OPTIONS") {
    return withCors(new Response(null, { status: 204 }), env);
  }

  try {
    // Treat HEAD like GET for public discovery paths so crawlers do not get 401.
    const method = request.method === "HEAD" ? "GET" : request.method;
    const isGetLike = method === "GET";

    if (isGetLike && url.pathname === "/robots.txt") {
      return robotsTxtResponse(request.method === "HEAD");
    }

    if (isGetLike && (url.pathname === "/" || url.pathname === "/admin")) {
      const admin = await renderAdminUiWithIntelEnhancements();
      if (request.method === "HEAD") {
        return new Response(null, { status: admin.status, headers: admin.headers });
      }
      return admin;
    }

    if (isGetLike && isGlobalPulseLogoPath(url.pathname)) {
      return serveGlobalPulseLogo(url.searchParams.has("v") ? 31536000 : 3600);
    }

    if (isGetLike && url.pathname === "/market-data-settings") {
      return Response.redirect(`${url.origin}/`, 302);
    }

    if (isGetLike && url.pathname === "/health") {
      return json(createHealthPayload(env), env);
    }

    // cron-center 每 5 分钟 GET 这里；必须在 API_TOKEN 校验之前，且不接受对外 token。
    if (request.method === "GET" && url.pathname === "/api/internal/cron") {
      const auth = await authorizeCron(request, env);
      if (auth === "no-secret") {
        throw new HttpError(503, "cron signing secret is not configured");
      }
      if (auth !== "ok") {
        throw new HttpError(401, "Unauthorized");
      }
      const now = new Date();
      if (ctx?.waitUntil) {
        ctx.waitUntil(runPulseCronTick(env, now));
      } else {
        await runPulseCronTick(env, now);
      }
      return json({ ok: true, accepted: true }, env, 202);
    }

    if (request.method === "POST" && url.pathname === "/api/telegram/webhook") {
      return handleTelegramWebhook(request, env, ctx);
    }

    if (url.pathname.startsWith("/api/admin/")) {
      return await handleAdminApi(request, env);
    }

    assertAuthenticated(request, env);

    if (request.method === "GET" && url.pathname === "/v1/providers") {
      return json({ providers: getProviderStatus(await createDeliveryEnv(env)) }, env);
    }

    if (request.method === "POST" && url.pathname === "/v1/messages") {
      const rawBody = await readJson(request);
      const incomingMessage = normalizeMessage(rawBody);

      return await deliverMessage(incomingMessage, env);
    }

    if (request.method === "POST" && url.pathname === "/v1/events/github-actions") {
      const rawBody = await readJson(request);
      const incomingMessage = normalizeGitHubActionsEvent(rawBody);

      return await deliverMessage(incomingMessage, env);
    }

    if (request.method === "POST" && url.pathname === "/v1/events/cloudflare") {
      const rawBody = await readOptionalJson(request);
      const incomingMessage = normalizeCloudflareEvent(rawBody, request);

      return await deliverMessage(incomingMessage, env);
    }

    return json({ error: "Not found" }, env, 404);
  } catch (error) {
    if (error instanceof HttpError) {
      return json({ error: error.message, details: error.details }, env, error.status);
    }

    console.error(error);

    return json({ error: "Internal server error" }, env, 500);
  }
}

async function handleAdminApi(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "POST" && url.pathname === "/api/admin/login") {
    const body = await readJson(request);
    const password = isRecord(body) && typeof body.password === "string" ? body.password : getBearerToken(request);
    assertAdminPassword(password, env);

    return json({ ok: true }, env);
  }

  assertAdminAuthenticated(request, env);

  if (request.method === "GET" && url.pathname === "/api/admin/market-data-settings") {
    return json({ settings: await getMarketDataProviderSettings(env) }, env);
  }

  if (request.method === "PUT" && url.pathname === "/api/admin/market-data-settings") {
    const body = await readJson(request);
    return json({ settings: await saveMarketDataProviderSettings(env, body) }, env);
  }

  if (request.method === "GET" && url.pathname === "/api/admin/settings") {
    const settings = await getAdminSettings(env);

    return json({
      settings,
      providers: getProviderStatus(mergeProviderSettings(env, settings)),
    }, env);
  }

  if (request.method === "PUT" && url.pathname === "/api/admin/settings") {
    const body = await readJson(request);
    await saveMarketDataSettingsFromAdminPayload(env, body);
    let settings: AppSettings;
    try {
      settings = await saveSettings(env, body);
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : "Invalid settings payload");
    }

    settings = await mergeMarketDataSettingsIntoAdminSettings(env, settings);

    return json({
      settings,
      providers: getProviderStatus(mergeProviderSettings(env, settings)),
    }, env);
  }

  if (request.method === "POST" && url.pathname === "/api/admin/preview") {
    const body = await readJson(request);
    const scheduleInput = isRecord(body) ? body.schedule : undefined;

    if (!scheduleInput) {
      throw new HttpError(400, "Field \"schedule\" is required");
    }

    const normalized = normalizeSettings({ schedules: [scheduleInput] });
    const schedule = normalized.schedules[0];

    if (!schedule) {
      throw new HttpError(400, "Field \"schedule\" must be an object");
    }

    return json({ preview: await createSchedulePreview(env, schedule) }, env);
  }

  if (request.method === "GET" && url.pathname === "/api/admin/logs") {
    const settings = await getSettings(env);
    return json({ logs: formatLogsForAdmin(await getLogs(env), settings).slice(0, 20) }, env);
  }

  if (request.method === "GET" && url.pathname === "/api/admin/diagnostics") {
    return json({ diagnostics: await createDiagnosticsPayload(env) }, env);
  }

  if (request.method === "GET" && url.pathname === "/api/admin/template-presets") {
    return json({ presets: TEMPLATE_PRESETS }, env);
  }

  if (request.method === "GET" && url.pathname === "/api/admin/model-presets") {
    return json({ presets: MODEL_PRESETS }, env);
  }

  if (request.method === "GET" && url.pathname === "/api/admin/autopilot") {
    const settings = await getAdminSettings(env);
    return json({ autopilot: settings.autopilot ?? createDefaultAutopilotSettings() }, env);
  }

  if (request.method === "PUT" && url.pathname === "/api/admin/autopilot") {
    const body = await readJson(request);
    const settings = await getAdminSettings(env);
    const next = normalizeSettings({
      ...settings,
      autopilot: isRecord(body) ? (body.autopilot ?? body) : settings.autopilot,
    });
    const saved = await saveSettings(env, next);
    return json({ autopilot: saved.autopilot }, env);
  }

  if (request.method === "POST" && url.pathname === "/api/admin/autopilot/scan") {
    const result = await runAutopilotRadar(env);
    return json({ ok: true, result }, env, 202);
  }

  if (request.method === "GET" && url.pathname.startsWith("/api/admin/continuity/")) {
    const scheduleId = decodeURIComponent(url.pathname.slice("/api/admin/continuity/".length));
    if (!scheduleId) throw new HttpError(400, "scheduleId is required");
    return json({
      snapshot: await getPulseSnapshot(env, scheduleId),
      delta: await getLatestContinuityDelta(env, scheduleId),
    }, env);
  }

  if (request.method === "GET" && url.pathname === "/api/admin/research-runs") {
    const limit = Number(url.searchParams.get("limit") || 20);
    return json({ runs: await listResearchRuns(env, limit) }, env);
  }

  if (request.method === "POST" && url.pathname === "/api/admin/telegram/bootstrap") {
    const result = await bootstrapTelegramBot(env, new URL(request.url).origin);
    return json({ ok: result.commands && result.webhook, ...result }, env, result.commands && result.webhook ? 200 : 502);
  }

  if (request.method === "POST" && url.pathname === "/api/admin/telegram/verify-commands") {
    const boot = await bootstrapTelegramBot(env, new URL(request.url).origin);
    const verify = await verifyTelegramCommands(env);
    return json({
      ok: boot.commands && boot.webhook && verify.ok,
      bootstrap: boot,
      verify,
    }, env, boot.commands && boot.webhook && verify.ok ? 200 : 502);
  }

  if (request.method === "POST" && url.pathname === "/api/admin/force-zh") {
    const current = await getAdminSettings(env);
    const next = forceChineseSettings(current);
    const settings = await saveSettings(env, next);
    return json({
      ok: true,
      language: settings.language,
      schedules: settings.schedules.map((s) => ({ id: s.id, name: s.name, language: s.language, targets: s.targets })),
    }, env);
  }

  if (request.method === "POST" && url.pathname === "/api/admin/test-push") {
    const body = await readJson(request);
    const target = isRecord(body) ? coerceProviderName(body.target) : undefined;
    if (!target) {
      throw new HttpError(400, "Field \"target\" must be a valid provider");
    }

    const settings = await getAdminSettings(env);
    const deliveryEnv = await createDeliveryEnv(env, settings);
    const provider = getProvider(target);
    if (!provider.isConfigured(deliveryEnv)) {
      throw new HttpError(400, `Provider \"${target}\" is not configured`);
    }

    const now = new Date();
    const zh = (settings.language || "zh") !== "en";
    const summary = await sendIncomingMessage({
      target,
      title: zh ? "📡 GlobalPulse 测试推送" : "📡 GlobalPulse test push",
      body: zh
        ? [
            "这是来自管理后台的 **手动测试消息**。",
            "",
            `🕒 时间：\`${now.toISOString()}\``,
            "",
            "> 如果收到这条消息，说明渠道凭证配置正确。",
          ].join("\n")
        : [
            "This is a **manual test message** from the Admin UI.",
            "",
            `🕒 Time: \`${now.toISOString()}\``,
            "",
            "> If you received this, the provider credentials work.",
          ].join("\n"),
      level: "info",
      tags: ["globalpulse", "test-push", target],
      metadata: {
        kind: "test_push",
        provider: target,
      },
    }, env, settings);

    await appendLog(env, {
      id: crypto.randomUUID(),
      scheduleName: `test:${target}`,
      ok: summary.ok,
      delivered: summary.delivered,
      failed: summary.failed,
      message: summary.ok
        ? (zh ? `测试推送已送达 ${target}` : `Test push delivered to ${target}`)
        : (zh
          ? `测试推送失败：${summary.results.filter((result) => !result.ok).map((result) => `${result.provider}: ${result.message}`).join("; ")}`
          : `Test push failed: ${summary.results.filter((result) => !result.ok).map((result) => `${result.provider}: ${result.message}`).join("; ")}`),
      createdAt: now.toISOString(),
      results: summary.results.map((result) => ({
        provider: result.provider,
        ok: result.ok,
        status: result.status,
        message: result.message,
      })),
    });

    return json({ ok: summary.ok, summary }, env, summary.ok ? 202 : 502);
  }

  if (request.method === "POST" && url.pathname === "/api/admin/retry") {
    const body = await readJson(request);
    const logId = isRecord(body) && typeof body.logId === "string" ? body.logId : undefined;
    if (!logId) {
      throw new HttpError(400, "Field \"logId\" is required");
    }

    const logs = await getLogs(env);
    const log = logs.find((entry) => entry.id === logId);
    if (!log) {
      throw new HttpError(404, "Log entry not found");
    }
    if (!log.scheduleId) {
      throw new HttpError(400, "This log cannot be retried because it has no scheduleId");
    }

    const summary = await runScheduleById(env, log.scheduleId);
    return json({ ok: summary.ok, summary }, env, summary.ok ? 202 : 502);
  }

  if (request.method === "POST" && url.pathname === "/api/admin/run") {
    const body = await readJson(request);
    const scheduleInput = isRecord(body) ? body.schedule : undefined;
    const scheduleId = isRecord(body) && typeof body.scheduleId === "string" ? body.scheduleId : undefined;

    if (scheduleInput) {
      const normalized = normalizeSettings({ schedules: [scheduleInput] });
      const schedule = normalized.schedules[0];

      if (!schedule) {
        throw new HttpError(400, "Field \"schedule\" must be an object");
      }

      const summary = await runSchedule(env, schedule);
      return json({ ok: summary.ok, summary }, env, 202);
    }

    if (!scheduleId) {
      throw new HttpError(400, "Field \"scheduleId\" is required when \"schedule\" is not provided");
    }

    const summary = await runScheduleById(env, scheduleId);
    return json({ ok: summary.ok, summary }, env, 202);
  }

  return json({ error: "Not found" }, env, 404);
}

async function getAdminSettings(env: Env): Promise<AppSettings> {
  return mergeMarketDataSettingsIntoAdminSettings(env, await getSettings(env));
}

async function mergeMarketDataSettingsIntoAdminSettings(env: Env, settings: AppSettings): Promise<AppSettings> {
  const marketDataSettings = await getMarketDataProviderSettings(env);
  return {
    ...settings,
    providerSettings: {
      ...(settings.providerSettings || {}),
      ...marketDataSettings,
    },
  };
}

async function saveMarketDataSettingsFromAdminPayload(env: Env, body: unknown): Promise<void> {
  if (!isRecord(body) || !isRecord(body.providerSettings)) {
    return;
  }

  const existing = await getMarketDataProviderSettings(env);
  await saveMarketDataProviderSettings(env, {
    ...existing,
    newsApiKey: readOptionalAdminSetting(body.providerSettings.newsApiKey, existing.newsApiKey),
    alphaVantageApiKey: readOptionalAdminSetting(body.providerSettings.alphaVantageApiKey, existing.alphaVantageApiKey),
    finnhubApiKey: readOptionalAdminSetting(body.providerSettings.finnhubApiKey, existing.finnhubApiKey),
    twelveDataApiKey: readOptionalAdminSetting(body.providerSettings.twelveDataApiKey, existing.twelveDataApiKey),
    coingeckoApiKey: readOptionalAdminSetting(body.providerSettings.coingeckoApiKey, existing.coingeckoApiKey),
  });
}

function readOptionalAdminSetting(value: unknown, fallback: string | undefined): string | undefined {
  if (typeof value !== "string") {
    return fallback;
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("••••")) {
    return fallback;
  }
  return trimmed;
}

async function deliverMessage(incomingMessage: IncomingMessageBody, env: Env): Promise<Response> {
  const summary = await sendIncomingMessage(incomingMessage, env);
  const status = summary.failed > 0 ? 502 : 202;

  return json(summary, env, status);
}

function isGlobalPulseLogoPath(pathname: string): boolean {
  return pathname === "/assets/globalpulse-project-logo.png"
    || pathname === "/assets/globalpulse-project-logo.svg"
    || pathname === "/assets/globalpulse-logo.jpg"
    || pathname === "/assets/globalpulse-project-logo.jpg"
    || pathname === "/assets/globalpulse-symbol-v5.jpg"
    || pathname === "/assets/globalpulse-symbol-v6.svg";
}

function serveGlobalPulseLogo(maxAgeSeconds: number): Response {
  const { contentType, body } = decodeLogoAsset(DEFAULT_GLOBALPULSE_LOGO_SRC);
  return new Response(body, {
    headers: {
      "Content-Type": contentType,
      "Cache-Control": `public, max-age=${maxAgeSeconds}`,
    },
  });
}

function decodeLogoAsset(src: string): { contentType: string; body: string | Uint8Array } {
  const match = /^data:([^;,]+)(?:;charset=[^;,]+)?(;base64)?,(.*)$/s.exec(src);
  if (!match) return { contentType: "image/png", body: "" };
  const contentType = match[1] ?? "application/octet-stream";
  const isBase64 = Boolean(match[2]);
  const payload = match[3] ?? "";
  if (!isBase64) return { contentType, body: decodeURIComponent(payload) };
  const bytes = Uint8Array.from(atob(payload), (char) => char.charCodeAt(0));
  return { contentType, body: bytes };
}

function formatLogsForAdmin(logs: Awaited<ReturnType<typeof getLogs>>, settings: AppSettings): Awaited<ReturnType<typeof getLogs>> {
  const timezone = settings.timezone || "UTC";
  const language = settings.language || "zh";

  return logs.map((log) => {
    const parsed = new Date(log.createdAt);
    if (Number.isNaN(parsed.getTime())) {
      return log;
    }

    return {
      ...log,
      createdAt: `${getLocalTimeParts(parsed, timezone, language).label} (${timezone})`,
    };
  });
}

function assertAuthenticated(request: Request, env: Env): void {
  if (!env.API_TOKEN) {
    throw new HttpError(500, "API_TOKEN is not configured");
  }

  const apiKey = request.headers.get("X-API-Key");
  const suppliedToken = getBearerToken(request) || apiKey;

  if (!suppliedToken || suppliedToken !== env.API_TOKEN) {
    throw new HttpError(401, "Unauthorized");
  }
}

function assertAdminAuthenticated(request: Request, env: Env): void {
  const suppliedPassword = getBearerToken(request) || request.headers.get("X-Admin-Password") || undefined;
  assertAdminPassword(suppliedPassword, env);
}

function assertAdminPassword(suppliedPassword: string | undefined, env: Env): void {
  if (!env.ADMIN_PASSWORD) {
    throw new HttpError(500, "ADMIN_PASSWORD is not configured");
  }

  if (!suppliedPassword || suppliedPassword !== env.ADMIN_PASSWORD) {
    // Prefer 404 over 401 so Google Search Console does not keep "blocked by 401"
    // for admin API paths discovered under the domain property.
    throw new HttpError(404, "Not found");
  }
}

function robotsTxtResponse(headOnly = false): Response {
  const body = `# GlobalPulse — public worker on pulse.xuxuclassmate.com
User-agent: *
Disallow: /api/
Disallow: /admin
Disallow: /v1/
Allow: /health
Allow: /assets/

Sitemap:
`;
  return new Response(headOnly ? null : body, {
    status: 200,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
      "X-Robots-Tag": "noindex",
    },
  });
}

function getBearerToken(request: Request): string | undefined {
  const authorization = request.headers.get("Authorization");

  return authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length).trim() : undefined;
}

async function readJson(request: Request): Promise<unknown> {
  const contentType = request.headers.get("Content-Type") ?? "";

  if (!contentType.includes("application/json")) {
    throw new HttpError(415, "Content-Type must be application/json");
  }

  try {
    return await request.json();
  } catch {
    throw new HttpError(400, "Request body must be valid JSON");
  }
}

async function readOptionalJson(request: Request): Promise<unknown> {
  if (!request.body) {
    return {};
  }

  return readJson(request);
}

function json(body: unknown, env: Env, status = 200): Response {
  return withCors(new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      ...jsonHeaders,
      "Cache-Control": "no-store",
    },
  }), env);
}

function withCors(response: Response, env: Env): Response {
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", env.CORS_ORIGIN || "*");
  headers.set("Access-Control-Allow-Methods", "GET,POST,PUT,OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Authorization,Content-Type,X-API-Key");
  headers.set("Vary", "Origin");

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
