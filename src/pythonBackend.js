import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

let backendProcess = null;

function isRequestLogLine(line) {
  return /\s"(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD)\s+\/.+HTTP\/[\d.]+"/.test(line);
}

function appendLogLine(filePath, line) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, `${new Date().toISOString()} ${line}\n`);
}

function pipeLogs(stream, prefix, requestLogFile) {
  if (!stream) return;
  stream.on("data", (chunk) => {
    const text = String(chunk || "").trim();
    if (!text) return;
    for (const line of text.split(/\r?\n/)) {
      if (line.trim()) {
        const prefixedLine = `${prefix}${line}`;
        if (requestLogFile && isRequestLogLine(line)) {
          appendLogLine(requestLogFile, prefixedLine);
          continue;
        }
        console.log(prefixedLine);
      }
    }
  });
}

export function ensurePythonBackendStarted(projectRoot) {
  if (process.env.FLASHFORGE_PYTHON_BACKEND_DISABLED === "1") {
    return null;
  }
  if (backendProcess && !backendProcess.killed) {
    return backendProcess;
  }

  const scriptPath = path.join(projectRoot, "python_backend", "flashforge_service.py");
  const venvPython = path.join(projectRoot, ".venv", "bin", "python");
  const pythonExecutable = fs.existsSync(venvPython) ? venvPython : "python3";
  const requestLogFile = path.join(projectRoot, "logs", "python-backend-requests.log");
  backendProcess = spawn(pythonExecutable, [scriptPath], {
    cwd: projectRoot,
    env: {
      ...process.env,
      FLASHFORGE_PYTHON_BACKEND_HOST: process.env.FLASHFORGE_PYTHON_BACKEND_HOST || "127.0.0.1",
      FLASHFORGE_PYTHON_BACKEND_PORT: process.env.FLASHFORGE_PYTHON_BACKEND_PORT || "9560",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  pipeLogs(backendProcess.stdout, "[flashforge-python-backend] ", requestLogFile);
  pipeLogs(backendProcess.stderr, "[flashforge-python-backend] ", requestLogFile);

  backendProcess.on("exit", (code, signal) => {
    console.log(`[flashforge-python-backend] exited (code=${code ?? "null"}, signal=${signal ?? "null"})`);
    backendProcess = null;
  });

  const stopBackend = () => {
    if (backendProcess && !backendProcess.killed) {
      backendProcess.kill("SIGTERM");
    }
  };
  process.once("exit", stopBackend);
  process.once("SIGINT", stopBackend);
  process.once("SIGTERM", stopBackend);

  return backendProcess;
}
