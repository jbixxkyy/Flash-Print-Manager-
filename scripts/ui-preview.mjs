import fs from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";
import { createUiOutput, latestFile, runFile, writeTextBoth } from "./ui-output.mjs";

const targetUrl = process.env.UI_PREVIEW_URL || "http://127.0.0.1:8080";

async function main() {
  const output = await createUiOutput("preview");
  const runOutputPath = runFile(output, "ui-preview.png");
  const latestOutputPath = latestFile(output, "ui-preview.png");

  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 980 } });

  try {
    await page.goto(targetUrl, { waitUntil: "networkidle", timeout: 30000 });
    const screenshot = await page.screenshot({ fullPage: true });
    await fs.writeFile(runOutputPath, screenshot);
    await fs.writeFile(latestOutputPath, screenshot);
    await writeTextBoth(
      output,
      "README.txt",
      [
        `UI preview for ${targetUrl}`,
        `Version folder: ${output.versionSlug}`,
        `Run folder: ${path.relative(process.cwd(), output.modeRunDir)}`,
        "",
        "Files:",
        "ui-preview.png",
        "",
      ].join("\n")
    );
    console.log(`Saved preview to ${runOutputPath}`);
    console.log(`Updated latest preview at ${latestOutputPath}`);
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(`UI preview failed: ${error.message}`);
  process.exitCode = 1;
});
