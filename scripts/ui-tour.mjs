import fs from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";
import { createUiOutput, latestFile, runFile, writeTextBoth } from "./ui-output.mjs";

const baseUrl = process.env.UI_PREVIEW_URL || "http://127.0.0.1:8080";
const requestedTargets = process.argv.slice(2);

const captureCatalog = {
  "desktop:dashboard": "desktop/dashboard.png",
  "desktop:files": "desktop/files.png",
  "desktop:files-selected": "desktop/files-selected.png",
  "desktop:files-search": "desktop/files-search.png",
  "desktop:tuning": "desktop/tuning.png",
  "desktop:devices": "desktop/devices.png",
  "desktop:settings": "desktop/settings.png",
  "mobile:dashboard": "mobile/dashboard.png",
  "mobile:camera": "mobile/camera.png",
  "mobile:files": "mobile/files.png",
  "mobile:tuning": "mobile/tuning.png",
};

function shouldCapture(target) {
  if (!requestedTargets.length) return true;
  return requestedTargets.includes(target);
}

function selectedManifest() {
  const allTargets = Object.entries(captureCatalog);
  if (!requestedTargets.length) {
    return allTargets.map(([, filePath]) => filePath);
  }
  return allTargets
    .filter(([target]) => requestedTargets.includes(target))
    .map(([, filePath]) => filePath);
}

function validateTargets() {
  if (!requestedTargets.length) return;
  const invalid = requestedTargets.filter((target) => !(target in captureCatalog));
  if (invalid.length) {
    throw new Error(
      `Unknown capture target(s): ${invalid.join(", ")}. Valid targets: ${Object.keys(captureCatalog).join(", ")}`
    );
  }
}

async function waitForApp(page) {
  await page.goto(baseUrl, { waitUntil: "networkidle", timeout: 30000 });
  await page.waitForSelector(".app-shell", { timeout: 15000 });
  await page.waitForTimeout(1200);
}

async function shot(page, output, group, name, locator = page.locator("body")) {
  const screenshot = await locator.screenshot();
  const runPath = runFile(output, group, `${name}.png`);
  const latestPath = latestFile(output, group, `${name}.png`);
  await fs.mkdir(path.dirname(runPath), { recursive: true });
  await fs.mkdir(path.dirname(latestPath), { recursive: true });
  await fs.writeFile(runPath, screenshot);
  await fs.writeFile(latestPath, screenshot);
}

async function clickView(page, view) {
  const nav = page.locator(`.nav-item[data-view="${view}"]`).first();
  await nav.click();
  await page.waitForTimeout(350);
}

async function captureDesktop(browser, output) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 980 } });
  await waitForApp(page);

  if (shouldCapture("desktop:dashboard")) {
    await shot(page, output, "desktop", "dashboard");
  }

  await clickView(page, "files");
  if (shouldCapture("desktop:files")) {
    await shot(page, output, "desktop", "files");
  }

  const infoButton = page.locator('#file-card-list [data-action="info"]').first();
  if ((shouldCapture("desktop:files-selected") || shouldCapture("desktop:files-search")) && await infoButton.count()) {
    await infoButton.click();
    await page.waitForTimeout(300);
    if (shouldCapture("desktop:files-selected")) {
      await shot(page, output, "desktop", "files-selected");
    }
  }

  const search = page.locator("#file-search");
  if (shouldCapture("desktop:files-search") && await search.count()) {
    await search.fill("cube");
    await page.waitForTimeout(250);
    await shot(page, output, "desktop", "files-search");
    await search.clear();
    await page.waitForTimeout(250);
  }

  await clickView(page, "devices");
  if (shouldCapture("desktop:devices")) {
    await shot(page, output, "desktop", "devices");
  }

  await clickView(page, "tuning");
  if (shouldCapture("desktop:tuning")) {
    await shot(page, output, "desktop", "tuning");
  }

  await clickView(page, "settings");
  if (shouldCapture("desktop:settings")) {
    await shot(page, output, "desktop", "settings");
  }

  await page.close();
}

async function captureMobile(browser, output) {
  const page = await browser.newPage({
    viewport: { width: 430, height: 932 },
    isMobile: true,
    hasTouch: true,
  });
  await waitForApp(page);

  if (shouldCapture("mobile:dashboard")) {
    await shot(page, output, "mobile", "dashboard");
  }

  await page.locator('.mobile-tab-item[data-view="camera"]').click();
  await page.waitForTimeout(350);
  if (shouldCapture("mobile:camera")) {
    await shot(page, output, "mobile", "camera");
  }

  await page.locator('.mobile-tab-item[data-view="files"]').click();
  await page.waitForTimeout(350);
  if (shouldCapture("mobile:files")) {
    await shot(page, output, "mobile", "files");
  }

  await page.locator('.mobile-tab-item[data-view="tuning"]').click();
  await page.waitForTimeout(350);
  if (shouldCapture("mobile:tuning")) {
    await shot(page, output, "mobile", "tuning");
  }

  await page.close();
}

async function writeManifest(output) {
  const manifest = selectedManifest();
  await writeTextBoth(
    output,
    "README.txt",
    [
      `UI tour captures for ${baseUrl}`,
      `Version folder: ${output.versionSlug}`,
      `Run folder: ${path.relative(process.cwd(), output.modeRunDir)}`,
      `Requested targets: ${requestedTargets.length ? requestedTargets.join(", ") : "all"}`,
      "",
      "Folders:",
      "- desktop",
      "- mobile",
      "",
      "Files:",
      ...manifest,
      "",
    ].join("\n")
  );
}

async function main() {
  validateTargets();
  const output = await createUiOutput("tour");
  const browser = await chromium.launch({ headless: true });
  try {
    await captureDesktop(browser, output);
    await captureMobile(browser, output);
    await writeManifest(output);
    console.log(`Saved UI tour to ${output.modeRunDir}`);
    console.log(`Updated latest UI tour at ${output.modeLatestDir}`);
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(`UI tour failed: ${error.message}`);
  process.exitCode = 1;
});
