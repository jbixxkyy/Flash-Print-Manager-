import fs from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";
import { createUiOutput, latestFile, runFile, writeJsonBoth, writeTextBoth } from "./ui-output.mjs";

const baseUrl = process.env.UI_PREVIEW_URL || "http://127.0.0.1:8080";

function slugify(value) {
  return String(value || "probe")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    || "probe";
}

function parseArgs(argv) {
  const options = {
    name: "probe",
    view: "",
    selector: "",
    clicks: [],
    waits: [],
    types: [],
    hover: [],
    press: [],
    asserts: [],
    flow: "",
    dumpSelector: "",
    fullPage: false,
  };

  for (const arg of argv) {
    if (arg.startsWith("--name=")) options.name = arg.slice("--name=".length);
    else if (arg.startsWith("--view=")) options.view = arg.slice("--view=".length);
    else if (arg.startsWith("--selector=")) options.selector = arg.slice("--selector=".length);
    else if (arg.startsWith("--flow=")) options.flow = arg.slice("--flow=".length);
    else if (arg.startsWith("--click=")) options.clicks.push(arg.slice("--click=".length));
    else if (arg.startsWith("--hover=")) options.hover.push(arg.slice("--hover=".length));
    else if (arg.startsWith("--press=")) options.press.push(arg.slice("--press=".length));
    else if (arg.startsWith("--wait=")) options.waits.push(Number(arg.slice("--wait=".length)) || 0);
    else if (arg.startsWith("--type=")) options.types.push(arg.slice("--type=".length));
    else if (arg.startsWith("--assert=")) options.asserts.push(arg.slice("--assert=".length));
    else if (arg.startsWith("--dump-selector=")) options.dumpSelector = arg.slice("--dump-selector=".length);
    else if (arg === "--full-page") options.fullPage = true;
  }

  return options;
}

async function saveScreenshot(page, output, name, selector, fullPage = false) {
  const fileName = `${name}.png`;
  const runPath = runFile(output, "shots", fileName);
  const latestPath = latestFile(output, "shots", fileName);
  await fs.mkdir(path.dirname(runPath), { recursive: true });
  await fs.mkdir(path.dirname(latestPath), { recursive: true });

  let buffer;
  if (selector) {
    const locator = page.locator(selector).first();
    await locator.waitFor({ state: "visible", timeout: 10000 });
    buffer = await locator.screenshot();
  } else {
    buffer = await page.screenshot({ fullPage });
  }

  await fs.writeFile(runPath, buffer);
  await fs.writeFile(latestPath, buffer);
  return {
    name: fileName,
    runPath,
    latestPath,
    selector: selector || null,
  };
}

async function activateView(page, view) {
  if (!view) return false;
  const desktopNav = page.locator(`.nav-item[data-view="${view}"]`).first();
  if (await desktopNav.count()) {
    await desktopNav.click();
    await page.waitForTimeout(350);
    return true;
  }
  const mobileNav = page.locator(`.mobile-tab-item[data-view="${view}"]`).first();
  if (await mobileNav.count()) {
    await mobileNav.click();
    await page.waitForTimeout(350);
    return true;
  }
  return false;
}

function parseSelectorTextPair(raw, flagName) {
  const divider = raw.indexOf("::");
  if (divider === -1) {
    throw new Error(`Invalid ${flagName} value: ${raw}. Use ${flagName}=<selector>::<text>`);
  }
  return {
    selector: raw.slice(0, divider),
    value: raw.slice(divider + 2),
  };
}

function parseAssert(raw) {
  const parts = raw.split("::");
  if (parts.length < 2) {
    throw new Error(`Invalid --assert value: ${raw}`);
  }
  const [kind, selector, expected = ""] = parts;
  return { action: "assert", kind, selector, expected };
}

async function loadFlow(flowPath) {
  const resolved = path.resolve(flowPath);
  const raw = await fs.readFile(resolved, "utf8");
  const flow = JSON.parse(raw);
  return { resolved, flow };
}

function buildFlowFromCli(options) {
  return {
    name: options.name,
    view: options.view,
    target_selector: options.selector,
    dump_selector: options.dumpSelector,
    full_page: options.fullPage,
    steps: [
      ...options.hover.map((selector) => ({ action: "hover", selector })),
      ...options.clicks.map((selector) => ({ action: "click", selector })),
      ...options.types.map((raw) => {
        const parsed = parseSelectorTextPair(raw, "--type");
        return { action: "type", selector: parsed.selector, text: parsed.value };
      }),
      ...options.press.map((key) => ({ action: "press", key })),
      ...options.waits.map((ms) => ({ action: "wait", ms })),
      ...options.asserts.map(parseAssert),
    ],
  };
}

async function ensureLocator(page, selector) {
  const locator = page.locator(selector).first();
  await locator.waitFor({ state: "visible", timeout: 10000 });
  return locator;
}

async function executeAssert(page, step) {
  const locator = page.locator(step.selector).first();

  if (step.kind === "visible") {
    await locator.waitFor({ state: "visible", timeout: 10000 });
    return { pass: true, detail: "visible" };
  }

  if (step.kind === "hidden") {
    await locator.waitFor({ state: "hidden", timeout: 10000 });
    return { pass: true, detail: "hidden" };
  }

  if (step.kind === "text_contains") {
    await locator.waitFor({ state: "visible", timeout: 10000 });
    const text = await locator.innerText();
    if (!text.includes(step.expected)) {
      throw new Error(`Assertion failed: text for ${step.selector} did not include "${step.expected}"`);
    }
    return { pass: true, detail: `text contains "${step.expected}"` };
  }

  if (step.kind === "count_at_least") {
    const count = await page.locator(step.selector).count();
    const min = Number(step.expected || 1);
    if (count < min) {
      throw new Error(`Assertion failed: ${step.selector} count ${count} is less than ${min}`);
    }
    return { pass: true, detail: `count ${count} >= ${min}` };
  }

  throw new Error(`Unknown assertion kind: ${step.kind}`);
}

async function dumpSelectorArtifacts(page, output, selector) {
  if (!selector) return null;
  const locator = await ensureLocator(page, selector);
  const html = await locator.evaluate((node) => node.outerHTML);
  const text = await locator.innerText().catch(() => "");
  await writeTextBoth(output, "selector.html", html);
  await writeTextBoth(output, "selector.txt", `${text}\n`);
  return { selector, htmlFile: "selector.html", textFile: "selector.txt" };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const loadedFlow = options.flow ? await loadFlow(options.flow) : null;
  const flow = loadedFlow?.flow || buildFlowFromCli(options);
  const probeName = slugify(flow.name || options.name);
  const targetSelector = flow.target_selector || options.selector || "";
  const dumpSelector = flow.dump_selector || options.dumpSelector || "";
  const fullPage = Boolean(flow.full_page || options.fullPage);
  const output = await createUiOutput("probe");
  const errors = [];
  const requests = [];
  const stepResults = [];
  const screenshots = [];
  let flowStatus = "passed";

  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 980 } });

  page.on("pageerror", (error) => {
    errors.push(`pageerror: ${error.message}`);
  });
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning" || message.type() === "log") {
      errors.push(`console:${message.type()}: ${message.text()}`);
    }
  });
  page.on("response", (response) => {
    if (response.status() >= 400) {
      requests.push(`${response.status()} ${response.request().method()} ${response.url()}`);
    }
  });

  try {
    await page.goto(baseUrl, { waitUntil: "networkidle", timeout: 30000 });
    await page.waitForSelector(".app-shell", { timeout: 15000 });
    await page.waitForTimeout(1200);

    const activated = await activateView(page, flow.view || options.view);
    screenshots.push(await saveScreenshot(page, output, `${probeName}-start`, targetSelector, fullPage));

    let index = 1;
    for (const step of flow.steps || []) {
      const result = { index, action: step.action, status: "passed" };
      try {
        if (step.action === "hover") {
          const locator = await ensureLocator(page, step.selector);
          await locator.hover();
          await page.waitForTimeout(step.wait_after_ms ?? 250);
        } else if (step.action === "click") {
          const locator = await ensureLocator(page, step.selector);
          await locator.click();
          await page.waitForTimeout(step.wait_after_ms ?? 350);
        } else if (step.action === "type") {
          const locator = await ensureLocator(page, step.selector);
          await locator.fill(step.text || "");
          await page.waitForTimeout(step.wait_after_ms ?? 250);
        } else if (step.action === "press") {
          await page.keyboard.press(step.key);
          await page.waitForTimeout(step.wait_after_ms ?? 250);
        } else if (step.action === "wait") {
          await page.waitForTimeout(Number(step.ms) || 0);
        } else if (step.action === "view") {
          await activateView(page, step.view);
        } else if (step.action === "assert") {
          result.assert = await executeAssert(page, step);
        } else if (step.action === "screenshot") {
          const shot = await saveScreenshot(page, output, `${probeName}-step-${index}-${slugify(step.name || "shot")}`, step.selector || targetSelector, Boolean(step.full_page ?? fullPage));
          screenshots.push(shot);
        } else {
          throw new Error(`Unknown step action: ${step.action}`);
        }

        if (step.screenshot !== false && step.action !== "screenshot") {
          const shot = await saveScreenshot(page, output, `${probeName}-step-${index}-${slugify(step.action)}`, targetSelector, fullPage);
          screenshots.push(shot);
          result.screenshot = path.relative(output.modeRunDir, shot.runPath);
        }
      } catch (error) {
        result.status = "failed";
        result.error = error.message || String(error);
        flowStatus = "failed";
        stepResults.push(result);
        throw error;
      }
      stepResults.push(result);
      index += 1;
    }

    screenshots.push(await saveScreenshot(page, output, `${probeName}-final`, targetSelector, fullPage));
    const selectorDump = await dumpSelectorArtifacts(page, output, dumpSelector);

    const result = {
      status: flowStatus,
      probe_name: probeName,
      base_url: baseUrl,
      flow_file: loadedFlow?.resolved || null,
      run_dir: output.modeRunDir,
      latest_dir: output.modeLatestDir,
      view: flow.view || options.view || null,
      target_selector: targetSelector || null,
      dump_selector: dumpSelector || null,
      view_activated: activated,
      steps: stepResults,
      screenshots: screenshots.map((item) => ({
        name: item.name,
        run_path: item.runPath,
        latest_path: item.latestPath,
        selector: item.selector,
      })),
      selector_dump: selectorDump,
      console_and_page_errors: errors,
      http_errors: requests,
    };

    const manifestLines = [
      `UI probe for ${baseUrl}`,
      `Version folder: ${output.versionSlug}`,
      `Run folder: ${path.relative(process.cwd(), output.modeRunDir)}`,
      `Probe name: ${probeName}`,
      `View: ${flow.view || options.view || "(none)"}`,
      `Selector screenshot target: ${targetSelector || "page"}`,
      `Flow file: ${loadedFlow?.resolved || "(generated from CLI)"}`,
      "",
      "Steps:",
      ...(stepResults.length
        ? stepResults.map((item) => `${item.index}. ${item.action} - ${item.status}${item.error ? ` - ${item.error}` : ""}`)
        : ["(none)"]),
      "",
      "Errors:",
      ...(errors.length ? errors : ["(none)"]),
      "",
      "HTTP >= 400:",
      ...(requests.length ? requests : ["(none)"]),
      "",
    ];

    await writeTextBoth(output, "README.txt", manifestLines.join("\n"));
    await writeTextBoth(output, "errors.txt", [...errors, "", ...requests].join("\n").trim() || "(none)\n");
    await writeJsonBoth(output, "result.json", result);

    console.log(`Saved UI probe to ${output.modeRunDir}`);
    console.log(`Updated latest UI probe at ${output.modeLatestDir}`);
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(`UI probe failed: ${error.message}`);
  process.exitCode = 1;
});
