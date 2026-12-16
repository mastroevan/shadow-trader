import { runTriggerAutomation } from "./automation";

let activeRun: Promise<void> | null = null;
let automationTimer: NodeJS.Timeout | null = null;

export function startAutomationScheduler() {
  if (process.env.AUTOMATION_ENABLED !== "true" || automationTimer) {
    return;
  }

  const intervalMs = getAutomationIntervalMs();

  automationTimer = setInterval(() => {
    if (activeRun) return;
    activeRun = runScheduledAutomation().finally(() => {
      activeRun = null;
    });
  }, intervalMs);
  automationTimer.unref?.();

  console.log(`Trigger automation enabled; running every ${intervalMs}ms.`);
}

export function stopAutomationScheduler() {
  if (automationTimer) {
    clearInterval(automationTimer);
    automationTimer = null;
  }
  return activeRun ?? Promise.resolve();
}

async function runScheduledAutomation() {
  try {
    const result = await runTriggerAutomation();

    if (result.actions.length > 0 || result.errors.length > 0) {
      console.log("Trigger automation run completed", {
        actions: result.actions.length,
        errors: result.errors.length,
      });
    }
  } catch (error) {
    console.warn("Trigger automation run failed:", error);
  }
}

function getAutomationIntervalMs() {
  const configured = Number(process.env.AUTOMATION_INTERVAL_MS);

  return Number.isFinite(configured) && configured >= 60_000
    ? configured
    : 900_000;
}
