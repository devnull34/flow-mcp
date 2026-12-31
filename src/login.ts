#!/usr/bin/env node
// One-time setup: opens the dedicated Chrome profile on Flow so the user can sign in by hand.
import { closeChrome, getFlowPage, PROFILE_DIR, runningHeadless } from "./chrome.js";
import { isRemoteChrome } from "./remote-download.js";

process.env.FLOW_MCP_HEADED = "1";
// Nobody can sign in to a Chrome without a window, so one left running that way is closed and opened again visibly.
const headless = await runningHeadless();
if (headless) {
  if (isRemoteChrome(headless)) {
    console.error("The Chrome on this port runs without a window on another computer. Sign in there, with FLOW_MCP_HEADLESS unset.");
    process.exit(1);
  }
  console.log("Chrome is running without a window (FLOW_MCP_HEADLESS=1). Closing it and opening a visible one...");
  await closeChrome();
}
const page = await getFlowPage();
await page.bringToFront();
console.log(`Chrome is open on ${page.url()}`);
console.log(`Profile: ${PROFILE_DIR}`);
console.log("Sign in to Google in that window, then open or create a Flow project. The session is kept for next time.");
process.exit(0);
