import express from "express";
import { ensureDiscordNotificationConfig } from "../discordNotifier.js";

export function createNotificationRouter(config, { saveConfig, authManager, discordNotifier }) {
  const router = express.Router();

  function makeWebhookId() {
    return `discord-webhook-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  }

  function requireAccess(accessType) {
    return (req, _res, next) => {
      if (authManager?.isLoginRequired()) {
        if (!authManager.isAuthenticated(req)) {
          next(Object.assign(new Error("login required"), { status: 401, code: "AUTH_REQUIRED" }));
          return;
        }
      }
      const auth = config.auth || {};
      const needsPassword = accessType === "write" ? auth.passwordForWrite : auth.passwordForRead;
      if (!needsPassword) {
        next();
        return;
      }
      if (req.header("x-secret") === auth.password) {
        next();
        return;
      }
      next(Object.assign(new Error("password required"), { status: 401, code: "PASSWORD_REQUIRED" }));
    };
  }

  router.get("/discord", requireAccess("read"), (_req, res) => {
    res.json(ensureDiscordNotificationConfig(config));
  });

  router.post("/discord", requireAccess("write"), (req, res, next) => {
    try {
      const current = ensureDiscordNotificationConfig(config);
      const body = req.body || {};
      const webhookUrl = String(body.webhookUrl || "").trim();
      const incomingWebhooks = Array.isArray(body.webhooks) ? body.webhooks : current.webhooks;
      const webhooks = incomingWebhooks
        .map((entry, index) => {
          const url = typeof entry === "string" ? entry.trim() : String(entry?.url || "").trim();
          if (!url) return null;
          return {
            id: String(entry?.id || makeWebhookId()),
            name: String(entry?.name || `Webhook ${index + 1}`),
            url,
          };
        })
        .filter(Boolean);

      if (webhookUrl && !webhooks.some((entry) => entry.url === webhookUrl)) {
        webhooks.push({
          id: makeWebhookId(),
          name: `Webhook ${webhooks.length + 1}`,
          url: webhookUrl,
        });
      }

      config.notifications.discord = {
        ...current,
        enabled: Boolean(body.enabled),
        webhookUrl: webhooks[0]?.url || webhookUrl,
        webhooks,
        events: {
          printStarted: body?.events?.printStarted !== false,
          printPaused: body?.events?.printPaused !== false,
          printCompleted: body?.events?.printCompleted !== false,
          uploadComplete: body?.events?.uploadComplete !== false,
          uploadFailed: body?.events?.uploadFailed !== false,
          printerError: body?.events?.printerError !== false,
        },
      };
      ensureDiscordNotificationConfig(config);
      saveConfig(config);
      discordNotifier?.refreshSchedule?.();
      res.json(config.notifications.discord);
    } catch (error) {
      next(error);
    }
  });

  router.delete("/discord/webhooks/:webhookId", requireAccess("write"), (req, res, next) => {
    try {
      const current = ensureDiscordNotificationConfig(config);
      const nextWebhooks = current.webhooks.filter((entry) => entry.id !== req.params.webhookId);
      config.notifications.discord = {
        ...current,
        webhooks: nextWebhooks,
        webhookUrl: nextWebhooks[0]?.url || "",
      };
      ensureDiscordNotificationConfig(config);
      saveConfig(config);
      discordNotifier?.refreshSchedule?.();
      res.json(config.notifications.discord);
    } catch (error) {
      next(error);
    }
  });

  router.post("/discord/test", requireAccess("write"), async (_req, res, next) => {
    try {
      const settings = ensureDiscordNotificationConfig(config);
      if (!settings.webhooks?.length) {
        throw Object.assign(new Error("discord webhook URL is required before sending a test"), { status: 400, code: "VALIDATION_ERROR" });
      }
      await discordNotifier.notifyEvent("uploadComplete", "main", "Discord Test", "Flashforge Discord alerts are connected and ready.");
      res.json({ success: true });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
