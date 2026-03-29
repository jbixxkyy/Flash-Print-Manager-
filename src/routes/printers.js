import express from "express";
import multer from "multer";
import { discoverPrinters } from "../printerDiscovery.js";
import {
  cancelPrinterJob,
  clearPrinterPlatform,
  deletePrinterFile,
  getCameraSnapshot,
  getPrinterCapabilities,
  getPrinterDashboardData,
  getPrinterDetail,
  getPrinterFileThumbnail,
  getPrinterFiles,
  getPrinterFilesDebug,
  getPrinterProduct,
  getPrinterSummary,
  homePrinterAxes,
  pausePrinterJob,
  proxyCameraStream,
  resumePrinterJob,
  runPrinterRequest,
  setPrinterCameraPower,
  setPrinterFiltration,
  setPrinterLed,
  setPrinterRunoutSensor,
  setPrinterTuning,
  startPrinterFile,
  uploadPrinterFile,
} from "../printerClient.js";

const upload = multer({ storage: multer.memoryStorage() });

export function createPrinterRouter(config, { saveConfig, authManager, discordNotifier }) {
  const router = express.Router();

  function getPrinter(printerId) {
    const printer = config.printers[printerId];
    if (!printer) {
      const error = new Error(`unknown printer ${printerId}`);
      error.status = 404;
      throw error;
    }
    return printer;
  }

  function normalizeFileName(fileName) {
    return String(fileName || "").split("/").pop();
  }

  function normalizeBoolean(value, fallback = false) {
    if (typeof value === "boolean") {
      return value;
    }
    if (typeof value === "string") {
      const normalized = value.trim().toLowerCase();
      if (["true", "1", "yes", "on"].includes(normalized)) {
        return true;
      }
      if (["false", "0", "no", "off", ""].includes(normalized)) {
        return false;
      }
    }
    if (typeof value === "number") {
      return value !== 0;
    }
    return fallback;
  }

  function normalizeInteger(value, fallback = 0) {
    const normalized = Number(value);
    return Number.isFinite(normalized) ? Math.max(0, Math.trunc(normalized)) : fallback;
  }

  function parseMaterialMappings(value) {
    if (Array.isArray(value)) {
      return value;
    }
    if (typeof value !== "string" || !value.trim()) {
      return [];
    }

    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function parsePrintOptions(body = {}) {
    return {
      levelingBeforePrint: normalizeBoolean(body.leveling_before_print ?? body.levelingBeforePrint, false),
      flowCalibration: normalizeBoolean(body.flow_calibration ?? body.flowCalibration, false),
      firstLayerInspection: normalizeBoolean(body.first_layer_inspection ?? body.firstLayerInspection, false),
      timeLapseVideo: normalizeBoolean(body.time_lapse_video ?? body.timeLapseVideo, false),
      useMatlStation: normalizeBoolean(body.use_matl_station ?? body.useMatlStation, false),
      gcodeToolCnt: normalizeInteger(body.gcode_tool_cnt ?? body.gcodeToolCnt, 0),
      materialMappings: parseMaterialMappings(body.material_mappings ?? body.materialMappings),
    };
  }

  function requirePort8898Credentials(printer, printerId) {
    if (!printer.serialNumber) {
      const error = new Error(`printer ${printerId} is missing serialNumber in config.json`);
      error.status = 400;
      throw error;
    }
    if (!printer.checkCode) {
      const error = new Error(`printer ${printerId} is missing checkCode in config.json`);
      error.status = 400;
      throw error;
    }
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

  router.get("/", async (_req, res, next) => {
    try {
      const printers = await Promise.all(Object.entries(config.printers).map(([id, printer]) => getPrinterSummary(id, printer)));
      res.json(printers);
    } catch (error) {
      next(error);
    }
  });

  router.get("/names", (_req, res) => {
    res.json(Object.keys(config.printers));
  });

  router.get("/configured", requireAccess("read"), (_req, res) => {
    const printers = Object.entries(config.printers || {}).map(([id, printer]) => ({
      id,
      ip: printer.ip || "",
      serialNumber: printer.serialNumber || "",
      checkCode: printer.checkCode || "",
    }));
    res.json(printers);
  });

  router.get("/discover", requireAccess("read"), async (_req, res, next) => {
    try {
      const configuredByIp = new Map(
        Object.entries(config.printers || {}).map(([id, printer]) => [printer.ip, { id, ...printer }]),
      );
      const discovered = await discoverPrinters();
      res.json(discovered.map((printer) => {
        const configured = configuredByIp.get(printer.ip);
        return {
          ...printer,
          configured: Boolean(configured),
          configuredId: configured?.id || null,
        };
      }));
    } catch (error) {
      next(error);
    }
  });

  router.post("/configured", requireAccess("write"), (req, res, next) => {
    try {
      const body = req.body || {};
      const id = String(body.id || "").trim();
      const ip = String(body.ip || "").trim();
      const serialNumber = String(body.serialNumber || "").trim();
      const checkCode = String(body.checkCode || "").trim();

      if (!id || !ip || !serialNumber || !checkCode) {
        throw Object.assign(new Error("id, ip, serialNumber, and checkCode are required"), {
          status: 400,
          code: "VALIDATION_ERROR",
        });
      }
      if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
        throw Object.assign(new Error("printer id must use letters, numbers, dash, or underscore"), {
          status: 400,
          code: "VALIDATION_ERROR",
        });
      }

      config.printers[id] = { ip, serialNumber, checkCode };
      saveConfig(config);
      res.json({ success: true, id });
    } catch (error) {
      next(error);
    }
  });

  router.delete("/configured/:printerId", requireAccess("write"), (req, res, next) => {
    try {
      const printerId = req.params.printerId;
      if (!config.printers[printerId]) {
        throw Object.assign(new Error(`unknown printer ${printerId}`), { status: 404, code: "NOT_FOUND" });
      }
      delete config.printers[printerId];
      saveConfig(config);
      res.json({ success: true });
    } catch (error) {
      next(error);
    }
  });

  router.get("/:printerId/info", requireAccess("read"), async (req, res, next) => {
    try {
      res.json(await runPrinterRequest(getPrinter(req.params.printerId), { type: "info" }));
    } catch (error) {
      next(error);
    }
  });

  router.get("/:printerId/status", requireAccess("read"), async (req, res, next) => {
    try {
      res.json(await runPrinterRequest(getPrinter(req.params.printerId), { type: "status" }));
    } catch (error) {
      next(error);
    }
  });

  router.get("/:printerId/temperatures", requireAccess("read"), async (req, res, next) => {
    try {
      res.json(await runPrinterRequest(getPrinter(req.params.printerId), { type: "temperatures" }));
    } catch (error) {
      next(error);
    }
  });

  router.get("/:printerId/progress", requireAccess("read"), async (req, res, next) => {
    try {
      res.json(await runPrinterRequest(getPrinter(req.params.printerId), { type: "progress" }));
    } catch (error) {
      next(error);
    }
  });

  router.get("/:printerId/head-position", requireAccess("read"), async (req, res, next) => {
    try {
      res.json(await runPrinterRequest(getPrinter(req.params.printerId), { type: "headPosition" }));
    } catch (error) {
      next(error);
    }
  });

  router.get("/:printerId/files", requireAccess("read"), async (req, res, next) => {
    try {
      res.json(await getPrinterFiles(getPrinter(req.params.printerId)));
    } catch (error) {
      next(error);
    }
  });

  router.get("/:printerId/dashboard-data", requireAccess("read"), async (req, res, next) => {
    try {
      const printer = getPrinter(req.params.printerId);
      requirePort8898Credentials(printer, req.params.printerId);
      res.json(await getPrinterDashboardData(printer));
    } catch (error) {
      next(error);
    }
  });

  router.get("/:printerId/files-debug", requireAccess("read"), async (req, res, next) => {
    try {
      res.json(await getPrinterFilesDebug(getPrinter(req.params.printerId)));
    } catch (error) {
      next(error);
    }
  });

  router.get("/:printerId/detail", requireAccess("read"), async (req, res, next) => {
    try {
      const printer = getPrinter(req.params.printerId);
      requirePort8898Credentials(printer, req.params.printerId);
      res.json(await getPrinterDetail(printer));
    } catch (error) {
      next(error);
    }
  });

  router.get("/:printerId/product", requireAccess("read"), async (req, res, next) => {
    try {
      const printer = getPrinter(req.params.printerId);
      requirePort8898Credentials(printer, req.params.printerId);
      res.json(await getPrinterProduct(printer));
    } catch (error) {
      next(error);
    }
  });

  router.get("/:printerId/capabilities", requireAccess("read"), async (req, res, next) => {
    try {
      const printer = getPrinter(req.params.printerId);
      requirePort8898Credentials(printer, req.params.printerId);
      res.json(await getPrinterCapabilities(printer));
    } catch (error) {
      next(error);
    }
  });

  router.get("/:printerId/file-thumbnail", requireAccess("read"), async (req, res, next) => {
    try {
      const printer = getPrinter(req.params.printerId);
      requirePort8898Credentials(printer, req.params.printerId);
      const fileName = normalizeFileName(req.query.file_name);
      const thumbnail = await getPrinterFileThumbnail(printer, fileName);
      res.set("Cache-Control", "private, max-age=300, stale-while-revalidate=60");
      res.type(thumbnail.contentType).send(thumbnail.bytes);
    } catch (error) {
      next(error);
    }
  });

  router.post("/:printerId/start-file", requireAccess("write"), async (req, res, next) => {
    try {
      const printer = getPrinter(req.params.printerId);
      requirePort8898Credentials(printer, req.params.printerId);
      const fileName = normalizeFileName(req.query.file_name);
      const result = await startPrinterFile(printer, fileName);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post("/:printerId/upload-file", requireAccess("write"), upload.single("file"), async (req, res, next) => {
    try {
      const printer = getPrinter(req.params.printerId);
      requirePort8898Credentials(printer, req.params.printerId);
      if (!req.file) {
        throw Object.assign(new Error("file is required"), { status: 400, code: "UPLOAD_ERROR" });
      }
      const sourceName = req.body.file_name || req.file.originalname || "upload.gcode";
      const fileName = normalizeFileName(sourceName);
      const printNow = String(req.body.print_now).toLowerCase() === "true";
      const result = await uploadPrinterFile(printer, req.file, { fileName, printNow });
      discordNotifier?.notifyEvent?.("uploadComplete", req.params.printerId, "Upload Complete", printNow ? `${fileName} uploaded and print was requested.` : `${fileName} uploaded to printer storage.`);
      res.json(result);
    } catch (error) {
      discordNotifier?.notifyEvent?.("uploadFailed", req.params.printerId, "Upload Failed", error.message || "The upload request failed.");
      next(error);
    }
  });

  router.post("/:printerId/delete-file", requireAccess("write"), async (req, res, next) => {
    try {
      const printer = getPrinter(req.params.printerId);
      requirePort8898Credentials(printer, req.params.printerId);
      res.json(await deletePrinterFile(printer, normalizeFileName(req.query.file_name)));
    } catch (error) {
      next(error);
    }
  });

  router.post("/:printerId/set-temperature/:tempIndex/:temperature", requireAccess("write"), async (req, res, next) => {
    try {
      res.json(await runPrinterRequest(getPrinter(req.params.printerId), {
        type: "setTemperature",
        index: Number(req.params.tempIndex),
        temperature: Number(req.params.temperature),
      }));
    } catch (error) {
      next(error);
    }
  });

  router.post("/:printerId/nozzle-temperature/:temperature", requireAccess("write"), async (req, res, next) => {
    try {
      res.json(await runPrinterRequest(getPrinter(req.params.printerId), {
        type: "setTemperature",
        index: 0,
        temperature: Number(req.params.temperature),
      }));
    } catch (error) {
      next(error);
    }
  });

  router.post("/:printerId/bed-temperature/:temperature", requireAccess("write"), async (req, res, next) => {
    try {
      res.json(await runPrinterRequest(getPrinter(req.params.printerId), {
        type: "setTemperature",
        index: 1,
        temperature: Number(req.params.temperature),
      }));
    } catch (error) {
      next(error);
    }
  });

  router.post("/:printerId/pause", requireAccess("write"), async (req, res, next) => {
    try {
      const printer = getPrinter(req.params.printerId);
      requirePort8898Credentials(printer, req.params.printerId);
      const result = await pausePrinterJob(printer);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post("/:printerId/resume", requireAccess("write"), async (req, res, next) => {
    try {
      const printer = getPrinter(req.params.printerId);
      requirePort8898Credentials(printer, req.params.printerId);
      res.json(await resumePrinterJob(printer));
    } catch (error) {
      next(error);
    }
  });

  router.post("/:printerId/home", requireAccess("write"), async (req, res, next) => {
    try {
      res.json(await homePrinterAxes(getPrinter(req.params.printerId)));
    } catch (error) {
      next(error);
    }
  });

  router.post("/:printerId/clear-platform", requireAccess("write"), async (req, res, next) => {
    try {
      const printer = getPrinter(req.params.printerId);
      requirePort8898Credentials(printer, req.params.printerId);
      res.json(await clearPrinterPlatform(printer));
    } catch (error) {
      next(error);
    }
  });

  router.post("/:printerId/cancel", requireAccess("write"), async (req, res, next) => {
    try {
      const printer = getPrinter(req.params.printerId);
      requirePort8898Credentials(printer, req.params.printerId);
      res.json(await cancelPrinterJob(printer));
    } catch (error) {
      next(error);
    }
  });

  router.post("/:printerId/led/:state", requireAccess("write"), async (req, res, next) => {
    try {
      const state = String(req.params.state || "").toLowerCase();
      if (!["on", "off"].includes(state)) {
        throw Object.assign(new Error("state must be 'on' or 'off'"), {
          status: 400,
          code: "VALIDATION_ERROR",
        });
      }
      const printer = getPrinter(req.params.printerId);
      requirePort8898Credentials(printer, req.params.printerId);
      res.json(await setPrinterLed(printer, state === "on"));
    } catch (error) {
      next(error);
    }
  });

  router.post("/:printerId/runout-sensor/:state", requireAccess("write"), async (req, res, next) => {
    try {
      const state = String(req.params.state || "").toLowerCase();
      if (!["on", "off"].includes(state)) {
        throw Object.assign(new Error("state must be 'on' or 'off'"), {
          status: 400,
          code: "VALIDATION_ERROR",
        });
      }
      const printer = getPrinter(req.params.printerId);
      res.json(await setPrinterRunoutSensor(printer, state === "on"));
    } catch (error) {
      next(error);
    }
  });

  router.post("/:printerId/camera-power/:state", requireAccess("write"), async (req, res, next) => {
    try {
      const state = String(req.params.state || "").toLowerCase();
      if (!["on", "off"].includes(state)) {
        throw Object.assign(new Error("state must be 'on' or 'off'"), {
          status: 400,
          code: "VALIDATION_ERROR",
        });
      }
      const printer = getPrinter(req.params.printerId);
      requirePort8898Credentials(printer, req.params.printerId);
      res.json(await setPrinterCameraPower(printer, state === "on"));
    } catch (error) {
      next(error);
    }
  });

  router.post("/:printerId/filtration/:mode", requireAccess("write"), async (req, res, next) => {
    try {
      const mode = String(req.params.mode || "").toLowerCase();
      if (!["internal", "external", "off"].includes(mode)) {
        throw Object.assign(new Error("mode must be 'internal', 'external', or 'off'"), {
          status: 400,
          code: "VALIDATION_ERROR",
        });
      }
      const printer = getPrinter(req.params.printerId);
      requirePort8898Credentials(printer, req.params.printerId);
      res.json(await setPrinterFiltration(printer, mode));
    } catch (error) {
      next(error);
    }
  });

  router.post("/:printerId/tuning", requireAccess("write"), async (req, res, next) => {
    try {
      const printer = getPrinter(req.params.printerId);
      requirePort8898Credentials(printer, req.params.printerId);

      const body = req.body || {};
      const speed = Number(body.speed);
      const zOffset = Number(body.zOffset);
      const chamberFan = Number(body.chamberFan);
      const coolingFan = Number(body.coolingFan);

      if ([speed, zOffset, chamberFan, coolingFan].some((value) => Number.isNaN(value))) {
        throw Object.assign(new Error("speed, zOffset, chamberFan, and coolingFan must be numbers"), {
          status: 400,
          code: "VALIDATION_ERROR",
        });
      }

      res.json(await setPrinterTuning(printer, { speed, zOffset, chamberFan, coolingFan }));
    } catch (error) {
      next(error);
    }
  });

  router.get("/:printerId/snapshot", async (req, res, next) => {
    try {
      const bytes = await getCameraSnapshot(getPrinter(req.params.printerId));
      res.type("image/jpeg").send(bytes);
    } catch (error) {
      next(error);
    }
  });

  router.get("/:printerId/camera", async (req, res, next) => {
    try {
      await proxyCameraStream(getPrinter(req.params.printerId), res);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
