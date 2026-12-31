import type { Page } from "playwright-core";

export interface GridEntry {
  id: string;
  title: string;
  kind: "image" | "video" | "scene";
  element: any;
}

export interface WalkGridOptions {
  // Upper bound on passes, so a grid that keeps changing can never loop forever.
  maxScrolls?: number;
  scrollStep?: number;
  settleMs?: number;
}

const TILE_JS = `(tile) => tile.getAttribute("data-media-id")
  || tile.querySelector("img[data-media-id]")?.getAttribute("data-media-id")
  || tile.querySelector("img")?.getAttribute("src")
  || ""`;

// Walks the virtualised project grid once, newest first, yielding each tile it has not seen before. Stops when a
// pass finds nothing new (the grid is unchanged or the end is reached) or after maxScrolls passes.
export async function* walkGrid(page: Page, opts: WalkGridOptions = {}): AsyncGenerator<GridEntry, void, unknown> {
  const maxScrolls = opts.maxScrolls ?? 50;
  const scrollStep = opts.scrollStep ?? 800;
  const settleMs = opts.settleMs ?? 400;
  const seen = new Set<string>();

  for (let pass = 0; pass < maxScrolls; pass++) {
    const tiles = await page.locator("flow-grid-tile-container").all();
    let added = 0;
    for (const tile of tiles) {
      const ariaLabel = (await tile.getAttribute("aria-label").catch(() => "")) ?? "";
      const title = (
        ariaLabel || String(await tile.locator(".tile-title, [data-title]").first().textContent().catch(() => "")) || "Untitled"
      ).trim();
      const id = String(await tile.evaluate(TILE_JS).catch(() => "")) || `title:${title}`;
      if (seen.has(id)) continue;
      seen.add(id);
      added++;
      const kind =
        (await tile.locator("flow-scene-tile").count().catch(() => 0)) > 0
          ? "scene"
          : (await tile.locator("flow-image-tile, img[data-media-id]").count().catch(() => 0)) > 0
            ? "image"
            : "video";
      yield { id, title, kind, element: tile };
    }
    if (!added) return;

    const scrolled = await page
      .evaluate((step: number) => {
        const before = window.scrollY || document.documentElement.scrollTop;
        window.scrollBy(0, step);
        return (window.scrollY || document.documentElement.scrollTop) !== before;
      }, scrollStep)
      .catch(() => false);
    if (!scrolled) return;
    if (settleMs) await new Promise((r) => setTimeout(r, settleMs));
  }
}

