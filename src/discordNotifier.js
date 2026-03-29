import { getPrinterDashboardData } from "./printerClient.js";

const DEFAULT_EVENTS = {
  printStarted: true,
  printPaused: true,
  printCompleted: true,
  uploadComplete: true,
  uploadFailed: true,
  printerError: true,
};

function normalizeEvents(events = {}) {
  return {
    printStarted: events.printStarted !== false,
    printPaused: events.printPaused !== false,
    printCompleted: events.printCompleted !== false,
    uploadComplete: events.uploadComplete !== false,
    uploadFailed: events.uploadFailed !== false,
    printerError: events.printerError !== false,
  };
}

function normalizeWebhookEntry(entry, index = 0) {
  const url = typeof entry === "string" ? entry.trim() : String(entry?.url || "").trim();
  const id = String(entry?.id || `discord-webhook-${index + 1}`).trim();
  const name = String(entry?.name || `Webhook ${index + 1}`).trim();
  return url ? { id, name, url } : null;
}

export function ensureDiscordNotificationConfig(config) {
  if (!config.notifications || typeof config.notifications !== "object") {
    config.notifications = {};
  }
  if (!config.notifications.discord || typeof config.notifications.discord !== "object") {
    config.notifications.discord = {};
  }
  const discord = config.notifications.discord;
  discord.enabled = Boolean(discord.enabled);
  discord.webhookUrl = String(discord.webhookUrl || "").trim();
  const rawWebhooks = Array.isArray(discord.webhooks) ? discord.webhooks : [];
  const normalizedWebhooks = rawWebhooks
    .map((entry, index) => normalizeWebhookEntry(entry, index))
    .filter(Boolean);
  if (discord.webhookUrl && !normalizedWebhooks.some((entry) => entry.url === discord.webhookUrl)) {
    normalizedWebhooks.unshift({
      id: "discord-webhook-1",
      name: "Webhook 1",
      url: discord.webhookUrl,
    });
  }
  discord.webhooks = normalizedWebhooks;
  discord.webhookUrl = discord.webhooks[0]?.url || discord.webhookUrl;
  discord.events = normalizeEvents(discord.events);
  discord.intervalMs = Math.max(15000, Number(discord.intervalMs) || 30000);
  return discord;
}

function normalizeMachineState(rawStatus, hasFile) {
  const value = String(rawStatus || "").trim().toLowerCase();
  if (value.includes("paused")) return "paused";
  if (value.includes("error") || value.includes("fail")) return "error";
  if (value.includes("complete")) return "completed";
  if (value.includes("build") || value.includes("print") || value.includes("resume")) return "printing";
  if (value.includes("heat")) return "heating";
  return hasFile ? "busy" : "ready";
}

function buildSnapshot(dashboard) {
  const status = dashboard?.status || {};
  const detail = dashboard?.detail?.detail || dashboard?.detail || {};
  const activeFileName = detail?.printFileName || status.current_file || "";
  const fileName = activeFileName ? String(activeFileName).split("/").pop() : "";
  const rawStatus = detail?.status || status?.machine_status || "";
  const detailProgress = Number(detail?.printProgress);
  const progressPercent = Number.isFinite(detailProgress)
    ? Math.round(detailProgress <= 1 ? detailProgress * 100 : detailProgress)
    : 0;
  return {
    fileName,
    machineState: normalizeMachineState(rawStatus, Boolean(fileName)),
    errorCode: String(detail?.errorCode || "").trim(),
    progressPercent,
  };
}

function getEventColor(type) {
  switch (type) {
    case "printCompleted":
    case "uploadComplete":
      return 0x2fbf71;
    case "printPaused":
      return 0xd8a23c;
    case "uploadFailed":
    case "printerError":
      return 0xd35f5f;
    default:
      return 0x4cb8d9;
  }
}

export function createDiscordNotifier(config) {
  ensureDiscordNotificationConfig(config);
  const lastSnapshots = new Map();
  let timer = null;
  let initialTimer = null;
  let pollInFlight = false;
  let lastTransportWarningAt = 0;

  function getSettings() {
    return ensureDiscordNotificationConfig(config);
  }

  async function sendDiscordMessage({ type, printerId, title, message }) {
    const settings = getSettings();
    if (!settings.enabled || !settings.webhooks?.length || settings.events[type] === false) {
      return false;
    }

    const payload = {
      username: "Flashforge Control",
      embeds: [
        {
          title,
          description: message,
          color: getEventColor(type),
          fields: [
            { name: "Printer", value: String(printerId || "main"), inline: true },
            { name: "Event", value: type, inline: true },
          ],
          timestamp: new Date().toISOString(),
        },
      ],
    };

    for (const webhook of settings.webhooks) {
      const response = await fetch(webhook.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        throw new Error(`discord webhook failed (${response.status})`);
      }
    }
    return true;
  }

  async function notifyEvent(type, printerId, title, message) {
    try {
      await sendDiscordMessage({ type, printerId, title, message });
    } catch (error) {
      console.warn("discord notification failed", error.message || error);
    }
  }

  async function pollOnce() {
    const settings = getSettings();
    if (!settings.enabled || !settings.webhooks?.length || pollInFlight) {
      return;
    }
    pollInFlight = true;
    try {
      const printers = Object.entries(config.printers || {});
      for (const [printerId, printer] of printers) {
        if (!printer?.ip || !printer?.serialNumber || !printer?.checkCode) {
          continue;
        }
        try {
          const dashboard = await getPrinterDashboardData(printer);
          const next = buildSnapshot(dashboard);
          const prev = lastSnapshots.get(printerId);
          lastSnapshots.set(printerId, next);
          if (!prev) {
            continue;
          }

          if (prev.machineState !== "printing" && next.machineState === "printing" && next.fileName) {
            await notifyEvent("printStarted", printerId, "Print Started", `${next.fileName} is now printing.`);
          }
          if (prev.machineState !== "paused" && next.machineState === "paused" && next.fileName) {
            await notifyEvent("printPaused", printerId, "Print Paused", `${next.fileName} is paused.`);
          }
          const completedNow =
            prev.fileName &&
            prev.machineState !== "completed" &&
            (next.machineState === "completed" ||
              ((prev.machineState === "printing" || prev.machineState === "paused") &&
                next.machineState === "ready" &&
                !next.fileName &&
                prev.progressPercent >= 90));
          if (completedNow) {
            await notifyEvent("printCompleted", printerId, "Print Completed", `${prev.fileName} finished successfully.`);
          }
          if (next.errorCode && next.errorCode !== prev.errorCode) {
            await notifyEvent("printerError", printerId, "Printer Error", `Printer reported error code ${next.errorCode}.`);
          } else if (prev.machineState !== "error" && next.machineState === "error") {
            await notifyEvent("printerError", printerId, "Printer Error", next.fileName ? `${next.fileName} entered an error state.` : "The printer entered an error state.");
          }
        } catch (error) {
          const message = String(error?.message || error || "");
          if (/fetch failed|ECONNREFUSED|socket hang up|network/i.test(message)) {
            const now = Date.now();
            if (now - lastTransportWarningAt > 5 * 60 * 1000) {
              console.warn(`discord monitor waiting for backend/printer for ${printerId}: ${message}`);
              lastTransportWarningAt = now;
            }
            continue;
          }
          console.warn(`discord monitor poll failed for ${printerId}`, message);
        }
      }
    } finally {
      pollInFlight = false;
    }
  }

  function schedule() {
    if (initialTimer) {
      clearTimeout(initialTimer);
      initialTimer = null;
    }
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    timer = setInterval(() => {
      pollOnce().catch((error) => console.warn("discord monitor failed", error.message || error));
    }, getSettings().intervalMs);
  }

  function start() {
    schedule();
    initialTimer = setTimeout(() => {
      pollOnce().catch((error) => {
        const message = String(error?.message || error || "");
        if (!/fetch failed|ECONNREFUSED|socket hang up|network/i.test(message)) {
          console.warn("discord monitor initial poll failed", message);
        }
      });
    }, 12000);
  }

  function stop() {
    if (initialTimer) {
      clearTimeout(initialTimer);
      initialTimer = null;
    }
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    defaults: DEFAULT_EVENTS,
    getSettings,
    notifyEvent,
    start,
    stop,
    refreshSchedule: schedule,
  };
}
