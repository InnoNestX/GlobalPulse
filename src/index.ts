import type { Env } from "./env";
import { handleRequest } from "./http";
import { runPulseCronTick } from "./cron-tick";
import { AppStateDurableObject } from "./app-state-do";

export { AppStateDurableObject };

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handleRequest(request, env, ctx);
  },
  // 生产环境由 cron-center HTTP 触发；scheduled 留给本地 wrangler --test-scheduled。
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runPulseCronTick(env, new Date(controller.scheduledTime)));
  },
};
