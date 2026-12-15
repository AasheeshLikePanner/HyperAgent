import type { CDPSession } from "@/cdp";
import type { DOMRect, IframeInfo } from "./types";
import { randomUUID } from "node:crypto";

const MAX_IN_FLIGHT = 8;
const MAX_ACTIVE_OBSERVATIONS = 32;
const COMMAND_TIMEOUT_MS = 30_000;

/** A timed-out CDP transport cannot be safely reused until its owner disposes it. */
export class ObservationSessionTimeoutError extends Error {
  constructor(method: string) {
    super(`CDP observation command ${method} timed out; session quarantined and must be disposed`);
    this.name = "ObservationSessionTimeoutError";
  }
}

interface AbortSubscription {
  callbacks: Set<() => void>;
  listener: () => void;
}

interface PermitWaiter {
  grant(): void;
  reject(error: unknown): void;
}

type ObservationSend = <T>(
  method: string,
  params?: Record<string, unknown>,
  onDispatch?: () => void,
) => Promise<T>;

/** Shared by all observation calls using the same CDP session adapter. */
class ObservationSession {
  private active = 0;
  private operations = 0;
  private readonly waiting: PermitWaiter[] = [];
  private readonly pending = new Set<(error: unknown) => void>();
  private failure?: ObservationSessionTimeoutError;
  private readonly abortSubscriptions = new Map<AbortSignal, AbortSubscription>();

  constructor(private readonly session: CDPSession) {}

  async run<T>(
    fn: (send: ObservationSend, cleanupSend: CDPSession["send"]) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    this.assertAvailable();
    signal?.throwIfAborted();
    if (this.operations >= MAX_ACTIVE_OBSERVATIONS) {
      throw new Error("Too many concurrent CDP observations on one session");
    }
    this.operations++;
    try {
      const send: ObservationSend = (method, params, onDispatch) =>
        this.send(method, params, signal, onDispatch);
      const result = await fn(send, this.send.bind(this));
      this.assertAvailable();
      return result;
    } catch (error) {
      // A deadline in a different worker must not be hidden by a node-local failure.
      this.assertAvailable();
      throw error;
    } finally {
      this.operations--;
    }
  }

  assertAvailable(): void {
    if (this.failure) throw this.failure;
  }

  /** A caller may share one signal across hundreds of queued requests. */
  private subscribeAbort(signal: AbortSignal | undefined, callback: () => void): () => void {
    if (!signal) return () => {};
    let subscription = this.abortSubscriptions.get(signal);
    if (!subscription) {
      const callbacks = new Set<() => void>();
      const listener = () => {
        for (const cb of callbacks) cb();
      };
      subscription = { callbacks, listener };
      this.abortSubscriptions.set(signal, subscription);
      signal.addEventListener("abort", listener, { once: true });
    }
    const current = subscription;
    current.callbacks.add(callback);
    return () => {
      current.callbacks.delete(callback);
      if (current.callbacks.size === 0) {
        signal.removeEventListener("abort", current.listener);
        this.abortSubscriptions.delete(signal);
      }
    };
  }

  private async acquire(signal?: AbortSignal): Promise<void> {
    this.assertAvailable();
    signal?.throwIfAborted();
    if (this.active < MAX_IN_FLIGHT) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      let cleanup = () => {};
      const waiter: PermitWaiter = {
        grant: () => { cleanup(); resolve(); },
        reject: (error) => { cleanup(); reject(error); },
      };
      const abort = () => {
        const index = this.waiting.indexOf(waiter);
        if (index !== -1) this.waiting.splice(index, 1);
        waiter.reject(signal?.reason);
      };
      this.waiting.push(waiter);
      cleanup = this.subscribeAbort(signal, abort);
    });
  }

  private release(): void {
    // Transfer directly to the oldest waiter; a quarantined session never dispatches again.
    const next = this.waiting.shift();
    if (next) next.grant();
    else this.active--;
  }

  private quarantine(method: string): void {
    if (this.failure) return;
    const error = new ObservationSessionTimeoutError(method);
    this.failure = error;
    for (const waiter of this.waiting.splice(0)) waiter.reject(error);
    for (const reject of this.pending) reject(error);
  }

  private waitForCommand<T>(command: Promise<T>, method: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.pending.delete(fail);
      };
      const fail = (error: unknown) => { cleanup(); reject(error); };
      const timer = setTimeout(() => this.quarantine(method), COMMAND_TIMEOUT_MS);
      this.pending.add(fail);
      // A late response or rejection is still consumed. It cannot revive the session.
      void command.then(
        (result) => { cleanup(); resolve(result); },
        fail,
      );
    });
  }

  private async send<T>(
    method: string,
    params?: Record<string, unknown>,
    signal?: AbortSignal,
    onDispatch?: () => void,
  ): Promise<T> {
    await this.acquire(signal);
    let dispatched = false;
    try {
      this.assertAvailable();
      signal?.throwIfAborted();
      // Do not release a permit on caller cancellation or timeout: CDP has no
      // command cancellation. A timed-out session is quarantined instead.
      onDispatch?.();
      const command = this.session.send<T>(method, params);
      dispatched = true;
      const tracked = command.finally(() => this.release());
      const result = await this.waitForCommand(tracked, method);
      signal?.throwIfAborted();
      return result;
    } finally {
      if (!dispatched) this.release();
    }
  }
}

const observationSessions = new WeakMap<CDPSession, ObservationSession>();

/** Reject work before issuing further commands on a known quarantined adapter. */
export function assertObservationSessionHealthy(session: CDPSession): void {
  observationSessions.get(session)?.assertAvailable();
}
function withObservationSession<T>(
  session: CDPSession,
  fn: (send: ObservationSend, cleanupSend: CDPSession["send"]) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  let state = observationSessions.get(session);
  if (!state) {
    state = new ObservationSession(session);
    observationSessions.set(session, state);
  }
  return state.run(fn, signal);
}

/** Limit queued work per observation, in addition to the shared session budget. */
async function forEachBounded<T>(
  items: readonly T[],
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  let failure: { error: unknown } | undefined;
  await Promise.all(
    Array.from({ length: Math.min(MAX_IN_FLIGHT, items.length) }, async () => {
      while (!failure && next < items.length) {
        const item = items[next++]!;
        try {
          await fn(item);
        } catch (error) {
          failure ??= { error };
        }
      }
    }),
  );
  if (failure) throw failure.error;
}

// Only tolerate documented node-local protocol failures. Session closure,
// context destruction, overload and unexpected errors invalidate the observation.
function isNodeUnavailable(error: unknown, geometry = false): boolean {
  if (!(error instanceof Error)) return false;
  return /(?:^|: )(?:Could not find node with given id|No node with given id found|Could not find object with given id)\.?$/.test(error.message)
    || (geometry && /(?:^|: )Could not compute box model\.?$/.test(error.message));
}

export async function annotateIframeBoundingBoxes(
  session: CDPSession,
  frameMap: Map<number, IframeInfo>,
  signal?: AbortSignal,
): Promise<void> {
  await withObservationSession(session, async (send) => {
    const boxes = new Map<IframeInfo, DOMRect>();
    await forEachBounded(Array.from(frameMap.values()), async (frameInfo) => {
      signal?.throwIfAborted();
      if (!frameInfo.iframeBackendNodeId) return;
      try {
        const response = await send<{ model?: { content?: number[] } }>(
          "DOM.getBoxModel",
          { backendNodeId: frameInfo.iframeBackendNodeId },
        );
        const content = response?.model?.content;
        if (!content || content.length < 8) return;
        const xs = [content[0]!, content[2]!, content[4]!, content[6]!];
        const ys = [content[1]!, content[3]!, content[5]!, content[7]!];
        const left = Math.min(...xs);
        const right = Math.max(...xs);
        const top = Math.min(...ys);
        const bottom = Math.max(...ys);
        const rect: DOMRect = {
          x: left, y: top, left, top, right, bottom,
          width: right - left, height: bottom - top,
        };
        boxes.set(frameInfo, rect);
      } catch (error) {
        if (error instanceof ObservationSessionTimeoutError) throw error;
        signal?.throwIfAborted();
        if (!isNodeUnavailable(error, true)) throw error;
      }
    });
    signal?.throwIfAborted();
    for (const [frameInfo, box] of boxes) frameInfo.absoluteBoundingBox = box;
  }, signal);
}

/** Fetch complete AX trees for same-process frames using one shared command budget. */
export async function fetchFrameAXTrees<T>(
  session: CDPSession,
  frameIds: readonly string[],
): Promise<Map<string, T[]>> {
  return withObservationSession(session, async (send) => {
    const results = new Map<string, T[]>();
    await forEachBounded([...new Set(frameIds)], async (frameId) => {
      const { nodes } = await send<{ nodes: T[] }>(
        "Accessibility.getFullAXTree",
        { frameId },
      );
      results.set(frameId, nodes);
    });
    return results;
  });
}

/** Browser-side, read-only scan. Executed in an isolated world for observation. */
export const scrollableElementsFunction = `function getScrollableElements(topN) {
  // Get the root <html> element
  const docEl = document.documentElement;

  // Initialize array to hold all scrollable elements
  // Always include the root <html> element as a fallback
  const scrollableElements = docEl ? [docEl] : [];

  // Scan all elements to find potential scrollable containers
  const allElements = document.querySelectorAll('*');
  for (const elem of allElements) {
    const style = window.getComputedStyle(elem);
    const overflowY = style.overflowY;

    const isPotentiallyScrollable =
      overflowY === 'auto' ||
      overflowY === 'scroll' ||
      overflowY === 'overlay';

    if (isPotentiallyScrollable) {
      const candidateScrollDiff = elem.scrollHeight - elem.clientHeight;
      // Use geometry rather than mutating scrollTop/scrollLeft during observation.
      if (elem !== docEl && candidateScrollDiff > 0 && typeof elem.scrollTo === 'function' && elem.clientHeight > 0) {
        scrollableElements.push(elem);
      }
    }
  }

  // Sort scrollable elements from largest scrollHeight to smallest
  scrollableElements.sort((a, b) => b.scrollHeight - a.scrollHeight);

  // If a topN limit is specified, return only the first topN elements
  if (topN !== undefined) {
    return scrollableElements.slice(0, topN);
  }

  // Return all found scrollable elements
  return scrollableElements;
}`;

interface RootFrame {
  id: string;
  loaderId: string;
}

interface RemoteObject {
  objectId?: string;
  subtype?: string;
}

/** Resolve live elements directly, without XPath reconstruction or per-element evaluation. */
export async function resolveScrollableBackendIds(
  session: CDPSession,
  signal?: AbortSignal,
): Promise<Set<number>> {
  return withObservationSession(session, async (send, cleanupSend) => {
    const group = `hyperagent-scrollables-${randomUUID()}`;
    const ids = new Set<number>();
    let groupMayExist = false;
    let failure: { error: unknown } | undefined;
    try {
      const { frameTree } = await send<{ frameTree: { frame: RootFrame } }>(
        "Page.getFrameTree",
      );
      const frame = frameTree.frame;
      const { executionContextId } = await send<{ executionContextId: number }>(
        "Page.createIsolatedWorld",
        { frameId: frame.id, worldName: "hyperagent-observation" },
      );
      const evaluated = await send<{
        result?: RemoteObject;
        exceptionDetails?: unknown;
      }>("Runtime.evaluate", {
        expression: `(${scrollableElementsFunction})()`,
        contextId: executionContextId,
        objectGroup: group,
        returnByValue: false,
      }, () => { groupMayExist = true; });
      if (evaluated.exceptionDetails || !evaluated.result?.objectId) {
        throw new Error("Scrollable element evaluation failed to return an object");
      }
      const properties = await send<{
        result: Array<{ name: string; value?: RemoteObject }>;
      }>("Runtime.getProperties", {
        objectId: evaluated.result.objectId,
        ownProperties: true,
      });
      const objects = properties.result.filter(
        (p) => /^(0|[1-9]\d*)$/.test(p.name) && p.value?.subtype === "node" && p.value.objectId,
      ).sort((a, b) => Number(a.name) - Number(b.name));
      // Preserve original discovery order even when replies arrive out of order.
      const resolved = new Map<string, number>();
      await forEachBounded(objects, async (property) => {
        try {
          const { node } = await send<{ node?: { backendNodeId?: number } }>(
            "DOM.describeNode", { objectId: property.value!.objectId },
          );
          if (node?.backendNodeId) resolved.set(property.name, node.backendNodeId);
        } catch (error) {
          if (error instanceof ObservationSessionTimeoutError) throw error;
          signal?.throwIfAborted();
          if (!isNodeUnavailable(error)) throw error;
        }
      });
      for (const property of objects) {
        const id = resolved.get(property.name);
        if (id !== undefined) ids.add(id);
      }
      const { frameTree: latest } = await send<{ frameTree: { frame: RootFrame } }>(
        "Page.getFrameTree",
      );
      if (latest.frame.id !== frame.id || latest.frame.loaderId !== frame.loaderId) {
        throw new Error("DOM capture invalidated by navigation during scrollable element resolution");
      }
    } catch (error) {
      failure = { error };
    }
    // Release only after all dispatched work has settled. Handle cleanup
    // outside finally so the original failure is never accidentally replaced.
    if (groupMayExist) {
      try {
        await cleanupSend("Runtime.releaseObjectGroup", { objectGroup: group });
      } catch (cleanupError) {
        if (failure?.error === cleanupError) throw cleanupError;
        if (failure || signal?.aborted) {
          throw new AggregateError(
            [failure ? failure.error : signal?.reason, cleanupError],
            "Observation and remote object cleanup failed",
          );
        }
        throw cleanupError;
      }
    }
    if (failure) throw failure.error;
    signal?.throwIfAborted();
    return ids;
  }, signal);
}
