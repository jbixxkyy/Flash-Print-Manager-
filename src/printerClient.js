import { Readable } from "node:stream";

const PRINTER_CAMERA_PORT = 8080;
const PRINTER_CAMERA_STREAM_PATH = "/?action=stream";
const DEFAULT_TIMEOUT_MS = 10000;
const THUMBNAIL_CACHE_TTL_MS = 10 * 60 * 1000;
const THUMBNAIL_CACHE_MAX_ENTRIES = 200;
const PYTHON_BACKEND_URL = process.env.FLASHFORGE_PYTHON_BACKEND_URL
  || `http://${process.env.FLASHFORGE_PYTHON_BACKEND_HOST || "127.0.0.1"}:${process.env.FLASHFORGE_PYTHON_BACKEND_PORT || "9560"}`;
const thumbnailCache = new Map();
const inflightThumbnailRequests = new Map();

function normalizeSerialNumber(serialNumber) {
  return String(serialNumber).startsWith("SN") ? String(serialNumber) : `SN${serialNumber}`;
}

function normalizeListedFileName(fileName) {
  return String(fileName || "").split("/").pop();
}

function compactPrinter(printer) {
  return {
    ip: printer.ip,
    serialNumber: normalizeSerialNumber(printer.serialNumber),
    checkCode: printer.checkCode,
  };
}

function getThumbnailCacheKey(printer, fileName) {
  return `${printer.ip}|${normalizeSerialNumber(printer.serialNumber)}|${normalizeListedFileName(fileName)}`;
}

function pruneThumbnailCache() {
  const now = Date.now();
  for (const [key, entry] of thumbnailCache.entries()) {
    if (!entry || entry.expiresAt <= now) {
      thumbnailCache.delete(key);
    }
  }

  while (thumbnailCache.size > THUMBNAIL_CACHE_MAX_ENTRIES) {
    const oldestKey = thumbnailCache.keys().next().value;
    if (!oldestKey) {
      break;
    }
    thumbnailCache.delete(oldestKey);
  }
}

function getCachedThumbnail(printer, fileName) {
  const key = getThumbnailCacheKey(printer, fileName);
  const entry = thumbnailCache.get(key);
  if (!entry) {
    return null;
  }
  if (entry.expiresAt <= Date.now()) {
    thumbnailCache.delete(key);
    return null;
  }
  thumbnailCache.delete(key);
  thumbnailCache.set(key, entry);
  return {
    bytes: Buffer.from(entry.bytes),
    contentType: entry.contentType,
    cached: true,
  };
}

function storeCachedThumbnail(printer, fileName, thumbnail) {
  pruneThumbnailCache();
  thumbnailCache.set(getThumbnailCacheKey(printer, fileName), {
    bytes: Buffer.from(thumbnail.bytes),
    contentType: thumbnail.contentType,
    expiresAt: Date.now() + THUMBNAIL_CACHE_TTL_MS,
  });
}

function invalidateThumbnail(printer, fileName) {
  thumbnailCache.delete(getThumbnailCacheKey(printer, fileName));
  inflightThumbnailRequests.delete(getThumbnailCacheKey(printer, fileName));
}

function withTimeout(ms) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), ms);
  return {
    signal: controller.signal,
    clear: () => clearTimeout(timeoutId),
  };
}

async function callPythonBackendJson(path, payload, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const timer = withTimeout(timeoutMs);
  try {
    const response = await fetch(`${PYTHON_BACKEND_URL}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: timer.signal,
    });

    const text = await response.text();
    let body = {};
    if (text) {
      try {
        body = JSON.parse(text);
      } catch (error) {
        throw new Error(`invalid JSON from python backend: ${error.message}`);
      }
    }

    if (!response.ok) {
      throw new Error(body?.error || body?.message || `python backend request failed (${response.status})`);
    }

    return body;
  } finally {
    timer.clear();
  }
}

async function callPythonBackendBinary(path, payload, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const timer = withTimeout(timeoutMs);
  try {
    const response = await fetch(`${PYTHON_BACKEND_URL}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: timer.signal,
    });

    if (!response.ok) {
      const text = await response.text();
      let body = {};
      try {
        body = text ? JSON.parse(text) : {};
      } catch {
        body = {};
      }
      throw new Error(body?.error || `python backend request failed (${response.status})`);
    }

    return {
      bytes: Buffer.from(await response.arrayBuffer()),
      contentType: response.headers.get("content-type") || "application/octet-stream",
    };
  } finally {
    timer.clear();
  }
}

async function uploadViaPythonBackend(printer, file, { fileName, printNow, levelingBeforePrint = false }) {
  const form = new FormData();
  form.append("printer", JSON.stringify(compactPrinter(printer)));
  form.append("fileName", normalizeListedFileName(fileName));
  form.append("printNow", String(Boolean(printNow)));
  form.append("levelingBeforePrint", String(Boolean(levelingBeforePrint)));
  form.append("file", new Blob([file.buffer], { type: "application/octet-stream" }), normalizeListedFileName(fileName));

  const timer = withTimeout(120000);
  try {
    const response = await fetch(`${PYTHON_BACKEND_URL}/v1/upload-file`, {
      method: "POST",
      body: form,
      signal: timer.signal,
    });

    const text = await response.text();
    let body = {};
    if (text) {
      try {
        body = JSON.parse(text);
      } catch (error) {
        throw new Error(`invalid JSON from python backend: ${error.message}`);
      }
    }

    if (!response.ok) {
      throw new Error(body?.error || body?.message || `python backend upload failed (${response.status})`);
    }

    return body;
  } finally {
    timer.clear();
  }
}

function formatDurationLabel(totalSeconds) {
  const seconds = Number(totalSeconds);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return null;
  }

  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);

  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  if (minutes > 0) {
    return secs > 0 ? `${minutes}m ${secs}s` : `${minutes}m`;
  }
  return `${secs}s`;
}

function parseDurationFromFileName(fileName) {
  const name = normalizeListedFileName(fileName).replace(/\.[^.]+$/, "");
  const matches = [...name.matchAll(/(?:^|[^a-z0-9])(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?(?=$|[^a-z0-9])/gi)]
    .map((match) => ({
      hours: Number(match[1] || 0),
      minutes: Number(match[2] || 0),
      seconds: Number(match[3] || 0),
      raw: match[0],
    }))
    .filter((match) => match.raw && (match.hours || match.minutes || match.seconds));

  if (!matches.length) {
    return { seconds: null, label: null };
  }

  const last = matches.at(-1);
  const seconds = (last.hours * 3600) + (last.minutes * 60) + last.seconds;
  return {
    seconds: seconds || null,
    label: formatDurationLabel(seconds),
  };
}

function parseMaterialFromFileName(fileName) {
  const name = normalizeListedFileName(fileName).toUpperCase();
  const match = name.match(/(?:^|[_\-.() ])[ ]*(PLA|PETG|ABS|ASA|TPU|PET|HIPS|NYLON|PC|PVA|WOOD|CF)(?=$|[_\-.() ])/);
  return match?.[1] || null;
}

function parseFileMetadata(fileName) {
  const displayName = normalizeListedFileName(fileName);
  const extension = displayName.includes(".") ? displayName.split(".").pop().toLowerCase() : "";
  const duration = parseDurationFromFileName(displayName);
  const material = parseMaterialFromFileName(displayName);

  return {
    display_name: displayName,
    extension,
    material,
    estimated_duration_seconds: duration.seconds,
    estimated_duration_label: duration.label,
  };
}

function applyRecentFileMetadata(file, recentDetail) {
  if (!recentDetail || typeof recentDetail !== "object") {
    return;
  }

  const materialName = recentDetail.materialName
    || recentDetail.materialType
    || recentDetail.material?.materialName
    || recentDetail.materialStationInfo?.[0]?.materialName
    || null;
  const printingTime = Number(recentDetail.printingTime || 0) || null;

  if (materialName && !file.material) {
    file.material = materialName;
  }
  if (printingTime && !file.estimated_duration_seconds) {
    file.estimated_duration_seconds = printingTime;
    file.estimated_duration_label = formatDurationLabel(printingTime);
  }
  file.recent_detail = recentDetail;
}

function normalizeRecentFileEntries(body) {
  const detailedEntries = Array.isArray(body?.gcodeListDetail) ? body.gcodeListDetail : [];
  if (detailedEntries.length) {
    return detailedEntries
      .filter((entry) => entry && typeof entry === "object")
      .map((entry) => ({
        name: normalizeListedFileName(entry.gcodeFileName || entry.fileName || entry.name),
        recent_detail: entry,
      }))
      .filter((entry) => entry.name);
  }

  const rawEntries = Array.isArray(body?.gcodeList) ? body.gcodeList : [];
  return rawEntries
    .map((entry) => {
      if (typeof entry === "string") {
        return { name: normalizeListedFileName(entry), recent_detail: null };
      }
      if (entry && typeof entry === "object") {
        return {
          name: normalizeListedFileName(entry.gcodeFileName || entry.fileName || entry.name),
          recent_detail: entry,
        };
      }
      return null;
    })
    .filter((entry) => entry?.name);
}

function mergePrinterFileEntries(tcpFiles, recentFiles) {
  const merged = new Map();

  for (const file of tcpFiles || []) {
    const name = normalizeListedFileName(file?.name);
    if (!name) {
      continue;
    }
    merged.set(name, {
      ...file,
      name,
      recent_detail: null,
    });
  }

  for (const recentFile of recentFiles || []) {
    const name = normalizeListedFileName(recentFile?.name);
    if (!name) {
      continue;
    }
    const existing = merged.get(name);
    merged.set(name, {
      ...(existing || { name }),
      name,
      recent_detail: recentFile.recent_detail || existing?.recent_detail || null,
    });
  }

  return [...merged.values()];
}

export async function runPrinterRequest(printer, request) {
  return callPythonBackendJson("/v1/run-request", {
    printer: compactPrinter(printer),
    request,
  }, { timeoutMs: request.type === "files" ? 15000 : DEFAULT_TIMEOUT_MS });
}

export async function getPrinterSummary(printerId, printer) {
  try {
    const status = await runPrinterRequest(printer, { type: "status" });
    return {
      name: printerId,
      is_online: true,
      current_file: status.current_file,
      firmware_version: null,
    };
  } catch {
    return {
      name: printerId,
      is_online: false,
      current_file: null,
      firmware_version: null,
    };
  }
}

export async function getPrinterDetail(printer) {
  return callPythonBackendJson("/v1/detail", {
    printer: compactPrinter(printer),
  }, { timeoutMs: 5000 });
}

export async function getPrinterProduct(printer) {
  return callPythonBackendJson("/v1/product", {
    printer: compactPrinter(printer),
  }, { timeoutMs: 5000 });
}

export async function getPrinterRecentFiles(printer) {
  return callPythonBackendJson("/v1/recent-files", {
    printer: compactPrinter(printer),
  }, { timeoutMs: 5000 });
}

export async function getPrinterCapabilities(printer) {
  return callPythonBackendJson("/v1/capabilities", {
    printer: compactPrinter(printer),
  }, { timeoutMs: 5000 });
}

export async function getPrinterDashboardData(printer) {
  return callPythonBackendJson("/v1/dashboard-data", {
    printer: compactPrinter(printer),
  }, { timeoutMs: 15000 });
}

export async function getPrinterFiles(printer) {
  const [status, tcpFiles, detailBody, recentFilesBody] = await Promise.all([
    runPrinterRequest(printer, { type: "status" }),
    runPrinterRequest(printer, { type: "files" }),
    getPrinterDetail(printer),
    getPrinterRecentFiles(printer),
  ]);

  const detail = detailBody?.detail || null;
  const recentFiles = normalizeRecentFileEntries(recentFilesBody);
  const files = mergePrinterFileEntries(tcpFiles, recentFiles);
  const currentFile = status.current_file;
  const normalizedCurrent = currentFile ? normalizeListedFileName(currentFile) : null;
  let foundActive = false;

  for (const file of files) {
    const normalizedFile = normalizeListedFileName(file.name);
    file.is_active = Boolean(currentFile && normalizedFile === normalizedCurrent);
    delete file.isActive;

    const metadata = parseFileMetadata(file.name);
    Object.assign(file, metadata, {
      type_label: metadata.extension ? metadata.extension.toUpperCase() : "FILE",
      duration_seconds: null,
      duration_label: null,
      remaining_seconds: null,
      remaining_label: null,
      layer_current: null,
      layer_total: null,
      progress_percent: null,
      source: "python-sidecar",
    });

    applyRecentFileMetadata(file, file.recent_detail);

    if (file.is_active) {
      file.duration_seconds = Number(detail?.printDuration || 0) || file.estimated_duration_seconds || null;
      file.duration_label = formatDurationLabel(file.duration_seconds) || file.estimated_duration_label;
      file.remaining_seconds = Number(detail?.estimatedTime || 0) || null;
      file.remaining_label = formatDurationLabel(file.remaining_seconds);
      file.layer_current = Number(detail?.printLayer || 0) || null;
      file.layer_total = Number(detail?.targetPrintLayer || 0) || null;
      const detailProgress = Number(detail?.printProgress);
      file.progress_percent = Number.isFinite(detailProgress)
        ? Math.round((detailProgress <= 1 ? detailProgress * 100 : detailProgress) * 10) / 10
        : null;
      foundActive = true;
    }
  }

  if (currentFile && !foundActive) {
    const metadata = parseFileMetadata(currentFile);
    const durationSeconds = Number(detail?.printDuration || 0) || metadata.estimated_duration_seconds || null;
    const remainingSeconds = Number(detail?.estimatedTime || 0) || null;
    const detailProgress = Number(detail?.printProgress);
    files.unshift({
      name: currentFile,
      is_active: true,
      ...metadata,
      type_label: metadata.extension ? metadata.extension.toUpperCase() : "FILE",
      duration_seconds: durationSeconds,
      duration_label: formatDurationLabel(durationSeconds) || metadata.estimated_duration_label,
      remaining_seconds: remainingSeconds,
      remaining_label: formatDurationLabel(remainingSeconds),
      layer_current: Number(detail?.printLayer || 0) || null,
      layer_total: Number(detail?.targetPrintLayer || 0) || null,
      progress_percent: Number.isFinite(detailProgress)
        ? Math.round((detailProgress <= 1 ? detailProgress * 100 : detailProgress) * 10) / 10
        : null,
      source: "python-sidecar",
    });
    applyRecentFileMetadata(files[0], recentFiles.find((file) => file.name === normalizeListedFileName(currentFile))?.recent_detail);
  }

  return files;
}

export async function getPrinterFilesDebug(printer) {
  return {
    retired: true,
    archive_file: "LEGACY_PRINTER_BACKEND_ARCHIVE.txt",
    message: "Legacy TCP files debug has been retired from runtime after the Python backend cutover.",
    printer: compactPrinter(printer),
  };
}

export async function startPrinterFile(printer, fileName) {
  return callPythonBackendJson("/v1/start-file", {
    printer: compactPrinter(printer),
    fileName: normalizeListedFileName(fileName),
    levelingBeforePrint: false,
  }, { timeoutMs: 15000 });
}

export async function deletePrinterFile(printer, fileName) {
  const normalizedFileName = normalizeListedFileName(fileName);
  const result = await callPythonBackendJson("/v1/delete-file", {
    printer: compactPrinter(printer),
    fileName: normalizedFileName,
  }, { timeoutMs: 15000 });
  invalidateThumbnail(printer, normalizedFileName);
  return result;
}

export async function getPrinterFileThumbnail(printer, fileName) {
  const normalizedFileName = normalizeListedFileName(fileName);
  const cached = getCachedThumbnail(printer, normalizedFileName);
  if (cached) {
    return cached;
  }

  const cacheKey = getThumbnailCacheKey(printer, normalizedFileName);
  const inflight = inflightThumbnailRequests.get(cacheKey);
  if (inflight) {
    return inflight;
  }

  const request = callPythonBackendBinary("/v1/thumbnail", {
    printer: compactPrinter(printer),
    fileName: normalizedFileName,
  }, { timeoutMs: 15000 })
    .then((thumbnail) => {
      storeCachedThumbnail(printer, normalizedFileName, thumbnail);
      return thumbnail;
    })
    .finally(() => {
      inflightThumbnailRequests.delete(cacheKey);
    });

  inflightThumbnailRequests.set(cacheKey, request);
  return request;
}

export async function uploadPrinterFile(printer, file, { fileName, printNow }) {
  const normalizedFileName = normalizeListedFileName(fileName);
  const result = await uploadViaPythonBackend(printer, file, { fileName: normalizedFileName, printNow });
  invalidateThumbnail(printer, normalizedFileName);
  return result;
}

export async function setPrinterLed(printer, enabled) {
  return callPythonBackendJson("/v1/action", {
    printer: compactPrinter(printer),
    action: enabled ? "led_on" : "led_off",
  }, { timeoutMs: 10000 });
}

export async function setPrinterRunoutSensor(printer, enabled) {
  return callPythonBackendJson("/v1/action", {
    printer: compactPrinter(printer),
    action: enabled ? "runout_on" : "runout_off",
  }, { timeoutMs: 10000 });
}

export async function homePrinterAxes(printer) {
  return callPythonBackendJson("/v1/action", {
    printer: compactPrinter(printer),
    action: "home",
  }, { timeoutMs: 15000 });
}

export async function clearPrinterPlatform(printer) {
  return callPythonBackendJson("/v1/action", {
    printer: compactPrinter(printer),
    action: "clear_platform",
  }, { timeoutMs: 10000 });
}

export async function pausePrinterJob(printer) {
  return callPythonBackendJson("/v1/action", {
    printer: compactPrinter(printer),
    action: "pause",
  }, { timeoutMs: 10000 });
}

export async function resumePrinterJob(printer) {
  return callPythonBackendJson("/v1/action", {
    printer: compactPrinter(printer),
    action: "resume",
  }, { timeoutMs: 10000 });
}

export async function cancelPrinterJob(printer) {
  return callPythonBackendJson("/v1/action", {
    printer: compactPrinter(printer),
    action: "cancel",
  }, { timeoutMs: 10000 });
}

export async function setPrinterTuning(printer, { speed, zOffset, chamberFan, coolingFan }) {
  return callPythonBackendJson("/v1/action", {
    printer: compactPrinter(printer),
    action: "tuning",
    speed,
    zOffset,
    chamberFan,
    coolingFan,
  }, { timeoutMs: 10000 });
}

export async function setPrinterCameraPower(printer, enabled) {
  return callPythonBackendJson("/v1/action", {
    printer: compactPrinter(printer),
    action: enabled ? "camera_on" : "camera_off",
  }, { timeoutMs: 10000 });
}

export async function setPrinterFiltration(printer, mode) {
  const actionMap = {
    internal: "filtration_internal",
    external: "filtration_external",
    off: "filtration_off",
  };

  if (!actionMap[mode]) {
    throw new Error(`unsupported filtration mode: ${mode}`);
  }

  return callPythonBackendJson("/v1/action", {
    printer: compactPrinter(printer),
    action: actionMap[mode],
  }, { timeoutMs: 10000 });
}

export async function openCameraStream(printer) {
  const timer = withTimeout(DEFAULT_TIMEOUT_MS);
  try {
    const response = await fetch(`http://${printer.ip}:${PRINTER_CAMERA_PORT}${PRINTER_CAMERA_STREAM_PATH}`, {
      signal: timer.signal,
    });
    if (!response.ok || !response.body) {
      throw new Error(`camera stream request failed with ${response.status}`);
    }
    return response;
  } finally {
    timer.clear();
  }
}

function extractBoundary(contentType) {
  const match = /boundary=([^;]+)/i.exec(contentType || "");
  return match?.[1] || "boundarydonotcross";
}

export async function getCameraSnapshot(printer) {
  const response = await openCameraStream(printer);
  const reader = response.body.getReader();
  const chunks = [];
  let totalLength = 0;
  const boundary = Buffer.from(`--${extractBoundary(response.headers.get("content-type"))}`);

  while (totalLength < 2_000_000) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    const chunk = Buffer.from(value);
    chunks.push(chunk);
    totalLength += chunk.length;
    const merged = Buffer.concat(chunks, totalLength);
    const firstBoundary = merged.indexOf(boundary);
    if (firstBoundary === -1) {
      continue;
    }
    const headerEnd = merged.indexOf(Buffer.from("\r\n\r\n"), firstBoundary);
    if (headerEnd === -1) {
      continue;
    }
    const secondBoundary = merged.indexOf(boundary, headerEnd + 4);
    if (secondBoundary === -1) {
      continue;
    }
    reader.cancel().catch(() => {});
    return merged.subarray(headerEnd + 4, secondBoundary - 2);
  }

  reader.cancel().catch(() => {});
  throw new Error("unable to extract snapshot from camera stream");
}

export async function proxyCameraStream(printer, res) {
  const response = await openCameraStream(printer);
  res.status(response.status);
  res.setHeader("content-type", response.headers.get("content-type") || "multipart/x-mixed-replace; boundary=boundarydonotcross");
  res.setHeader("cache-control", "no-store, no-cache, must-revalidate");
  res.setHeader("pragma", "no-cache");
  Readable.fromWeb(response.body).pipe(res);
}
