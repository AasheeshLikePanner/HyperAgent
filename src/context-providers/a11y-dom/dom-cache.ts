import type { Page } from "playwright-core";
import type { A11yDOMState } from "./types";

const MAX_CACHE_AGE_MS = 1000;

interface PageCacheState {
  generation: number;
  closed: boolean;
  nextCapture: number;
  publishedCapture: number;
  entry?: { state: A11yDOMState; timestamp: number };
}

interface CaptureToken {
  readonly page: Page;
  readonly generation: number;
  readonly order: number;
}

type Publication = "stored" | "invalidated" | "superseded";

/** Short-lived snapshots; invalidation and publication are separate operations. */
class DomSnapshotCache {
  private readonly pages = new WeakMap<Page, PageCacheState>();

  private stateFor(page: Page): PageCacheState {
    let state = this.pages.get(page);
    if (!state) {
      state = { generation: 0, closed: page.isClosed(), nextCapture: 0, publishedCapture: 0 };
      this.pages.set(page, state);
      if (state.closed) return state;
      const invalidate = () => this.invalidate(page);
      page.on("framenavigated", invalidate);
      page.on("frameattached", invalidate);
      page.on("framedetached", invalidate);
      page.on("crash", invalidate);
      page.once("close", () => {
        const current = this.pages.get(page);
        if (current) current.closed = true;
        invalidate();
        page.off("framenavigated", invalidate);
        page.off("frameattached", invalidate);
        page.off("framedetached", invalidate);
        page.off("crash", invalidate);
      });
    }
    return state;
  }

  get(page: Page): A11yDOMState | null {
    const state = this.pages.get(page);
    if (!state?.entry || state.closed) return null;
    if (Date.now() - state.entry.timestamp > MAX_CACHE_AGE_MS) {
      // Expiration is not a document mutation and must not invalidate in-flight captures.
      state.entry = undefined;
      return null;
    }
    return state.entry.state;
  }

  beginCapture(page: Page): CaptureToken {
    const state = this.stateFor(page);
    if (state.closed) throw new Error("Cannot observe a closed page");
    return { page, generation: state.generation, order: ++state.nextCapture };
  }

  isCurrent(page: Page, token: CaptureToken): boolean {
    const state = this.pages.get(page);
    return token.page === page && !!state && !state.closed && state.generation === token.generation;
  }

  publish(page: Page, token: CaptureToken, snapshot: A11yDOMState): Publication {
    if (!this.isCurrent(page, token)) return "invalidated";
    const state = this.stateFor(page);
    if (token.order <= state.publishedCapture) return "superseded";
    state.publishedCapture = token.order;
    state.entry = { state: snapshot, timestamp: Date.now() };
    return "stored";
  }

  invalidate(page: Page): void {
    const state = this.stateFor(page);
    state.generation++;
    state.entry = undefined;
  }
}

export const domSnapshotCache = new DomSnapshotCache();

export function markDomSnapshotDirty(page: Page): void {
  domSnapshotCache.invalidate(page);
}
