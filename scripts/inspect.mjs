#!/usr/bin/env node
import { chromium } from "playwright-core";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

// Read-only CLI inspector script restricted to a FLOW_MCP_TAB test tab that connects over CDP,
// takes ariaSnapshot / compact DOM summary, supports --diff <prev.json>, and never clicks/types/submits.
async function main() {
  const tabFilter = process.env.FLOW_MCP_TAB ?? "flow.google.com";
  const cdpPort = process.env.FLOW_CDP_PORT ?? "9333";
  const diffPath = process.argv.indexOf("--diff");
  const prevJsonPath = diffPath !== -1 ? process.argv[diffPath + 1] : undefined;

  const res = await fetch(`http://127.0.0.1:${cdpPort}/json`).catch(() => null);
  if (!res || !res.ok) {
    console.error(`Error: Could not connect to Chrome CDP at port ${cdpPort}. Ensure Chrome is running with remote debugging.`);
    process.exit(1);
  }

  const targets = (await res.json()) as Array<{ type: string; url: string; webSocketDebuggerUrl: string }>;
  const target = targets.find((t) => t.type === "page" && t.url.includes(tabFilter));

  if (!target) {
    console.error(`Error: No tab matching "${tabFilter}" found in CDP target list.`);
    process.exit(1);
  }

  const browser = await chromium.connectOverCDP(target.webSocketDebuggerUrl);
  const contexts = browser.contexts();
  const context = contexts[0] || (await browser.newContext());
  const pages = context.pages();
  const page = pages.find((p) => p.url().includes(tabFilter)) || pages[0];

  if (!page) {
    console.error("Error: Could not acquire page from CDP session.");
    await browser.close();
    process.exit(1);
  }

  const url = page.url();
  const title = await page.title();
  
  // Get ariaSnapshot if available or serialize compact DOM summary
  let snapshot = "";
  try {
    // @ts-ignore
    if (typeof page.ariaSnapshot === "function") {
      // @ts-ignore
      snapshot = await page.ariaSnapshot();
    }
  } catch {
    // fallback to compact DOM summary
  }

  if (!snapshot) {
    snapshot = await page.evaluate(() => {
      const walk = (el: Element): any => {
        return {
          tag: el.tagName.toLowerCase(),
          text: el.textContent?.trim().slice(0, 50),
          role: el.getAttribute("role"),
          label: el.getAttribute("aria-label"),
          children: Array.from(el.children).slice(0, 10).map(walk),
        };
      };
      return JSON.stringify(walk(document.body), null, 2);
    });
  }

  const report = {
    timestamp: new Date().toISOString(),
    url,
    title,
    snapshot,
  };

  if (prevJsonPath && existsSync(resolve(prevJsonPath))) {
    const prev = JSON.parse(readFileSync(resolve(prevJsonPath), "utf8"));
    console.log("=== COMPARISON WITH PREVIOUS INSPECTION ===");
    console.log(`URL: ${prev.url} -> ${url}`);
    console.log(`Title: ${prev.title} -> ${title}`);
    const changed = prev.snapshot !== snapshot;
    console.log(`Snapshot changed: ${changed}`);
  } else {
    console.log(JSON.stringify(report, null, 2));
  }

  await browser.close();
}

main().catch((err) => {
  console.error("Inspector error:", err);
  process.exit(1);
});
