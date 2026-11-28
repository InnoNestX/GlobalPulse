import type { Env } from "./env";
import { runDueSchedules } from "./scheduler";
import { runAutopilotRadar } from "./autopilot";
import { saveLastCronState } from "./diagnostics";

/**
 * 一次 tick：跑到期日程 + Autopilot Radar，并写入 lastCron 诊断。
 * cron-center 的 HTTP 入口与本地 `scheduled()` 共用，避免两套逻辑分叉。
 */
export async function runPulseCronTick(env: Env, now: Date): Promise<void> {
  try {
    const result = await runDueSchedules(env, now);
    const autopilot = await runAutopilotRadar(env, now).catch((error) => {
      console.warn("Autopilot radar failed", error);
      return { checked: 0, triggered: 0, skipped: 0, triggers: [] };
    });
    await saveLastCronState(env, {
      at: now.toISOString(),
      checked: result.checked,
      executed: result.executed,
      skipped: result.skipped,
      ok: true,
      message: `checked=${result.checked} executed=${result.executed} skipped=${result.skipped}; autopilot triggered=${autopilot.triggered}`,
    });
  } catch (error) {
    await saveLastCronState(env, {
      at: now.toISOString(),
      checked: 0,
      executed: 0,
      skipped: 0,
      ok: false,
      message: error instanceof Error ? error.message : "Cron run failed",
    });
    throw error;
  }
}
