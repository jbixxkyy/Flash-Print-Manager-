import fs from "node:fs/promises";
import path from "node:path";

const projectRoot = path.resolve(".");

function timestampSlug() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

async function readPackageVersion() {
  const packageJsonPath = path.join(projectRoot, "package.json");
  const raw = await fs.readFile(packageJsonPath, "utf8");
  const pkg = JSON.parse(raw);
  return String(pkg.version || "0.0.0");
}

export async function createUiOutput(mode) {
  const version = await readPackageVersion();
  const versionSlug = `flash-pilot-v${version}`;
  const runSlug = timestampSlug();
  const baseDir = path.join(projectRoot, "tmp", versionSlug);
  const runsDir = path.join(baseDir, "runs");
  const runDir = path.join(runsDir, runSlug);
  const latestDir = path.join(baseDir, "latest");
  const modeRunDir = path.join(runDir, mode);
  const modeLatestDir = path.join(latestDir, mode);

  await fs.mkdir(modeRunDir, { recursive: true });
  await fs.rm(modeLatestDir, { recursive: true, force: true });
  await fs.mkdir(modeLatestDir, { recursive: true });

  return {
    version,
    versionSlug,
    runSlug,
    baseDir,
    runDir,
    latestDir,
    modeRunDir,
    modeLatestDir,
  };
}

export async function writeTextBoth(output, relativePath, contents) {
  const runPath = path.join(output.modeRunDir, relativePath);
  const latestPath = path.join(output.modeLatestDir, relativePath);

  await fs.mkdir(path.dirname(runPath), { recursive: true });
  await fs.mkdir(path.dirname(latestPath), { recursive: true });

  await fs.writeFile(runPath, contents, "utf8");
  await fs.writeFile(latestPath, contents, "utf8");
}

export async function writeJsonBoth(output, relativePath, value) {
  await writeTextBoth(output, relativePath, `${JSON.stringify(value, null, 2)}\n`);
}

export function runFile(output, ...segments) {
  return path.join(output.modeRunDir, ...segments);
}

export function latestFile(output, ...segments) {
  return path.join(output.modeLatestDir, ...segments);
}
