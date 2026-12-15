/**
 * Scrollable element detection utilities
 * Detects elements with overflow scrolling for enhanced accessibility tree
 */

import type { Page, Frame } from 'playwright-core';
import type { CDPSession } from '@/cdp';
import { resolveScrollableBackendIds, scrollableElementsFunction } from './observation-cdp';

/**
 * Browser-side functions to detect scrollable elements
 * These will be injected into the page context
 */
export const scrollableDetectionScript = `
/**
 * Finds and returns a list of scrollable elements on the page,
 * ordered from the element with the largest scrollHeight to the smallest.
 *
 * @param topN Optional maximum number of scrollable elements to return
 * @returns Array of scrollable HTMLElements sorted by descending scrollHeight
 */
${scrollableElementsFunction}

/**
 * Generate XPath for an element
 */
function generateXPathForElement(element) {
  if (element.id && element.id.toString().trim() !== '') {
    return \`//\${element.tagName.toLowerCase()}[@id="\${element.id}"]\`;
  }

  const segments = [];
  let currentElement = element;

  while (currentElement && currentElement.nodeType === Node.ELEMENT_NODE) {
    let index = 0;
    let hasSiblings = false;
    let sibling = currentElement.previousSibling;

    while (sibling) {
      if (
        sibling.nodeType === Node.ELEMENT_NODE &&
        sibling.nodeName === currentElement.nodeName
      ) {
        index++;
        hasSiblings = true;
      }
      sibling = sibling.previousSibling;
    }

    if (!hasSiblings) {
      sibling = currentElement.nextSibling;
      while (sibling) {
        if (
          sibling.nodeType === Node.ELEMENT_NODE &&
          sibling.nodeName === currentElement.nodeName
        ) {
          hasSiblings = true;
          break;
        }
        sibling = sibling.nextSibling;
      }
    }

    const tagName = currentElement.nodeName.toLowerCase();
    const xpathIndex = hasSiblings ? \`[\${index + 1}]\` : '';
    segments.unshift(\`\${tagName}\${xpathIndex}\`);

    currentElement = currentElement.parentElement;
  }

  return '/' + segments.join('/');
}

/**
 * Get XPaths for all scrollable elements
 */
function getScrollableElementXpaths(topN) {
  const scrollableElems = getScrollableElements(topN);
  const xpaths = [];
  for (const elem of scrollableElems) {
    const xpath = generateXPathForElement(elem);
    xpaths.push(xpath);
  }
  return xpaths;
}

// Expose to window for CDP evaluation
window.__hyperagent_getScrollableElementXpaths = getScrollableElementXpaths;
`;

/**
 * Inject scrollable detection functions into the page context
 */
export async function injectScrollableDetection(page: Page): Promise<void> {
  await page.evaluate(scrollableDetectionScript);
}

/**
 * Get XPaths of scrollable elements from the page or frame
 */
export async function getScrollableElementXpaths(
  pageOrFrame: Page | Frame,
  topN?: number
): Promise<string[]> {
  try {
    const xpaths = await pageOrFrame.evaluate((n) => {
      const target = window as Window & {
        __hyperagent_getScrollableElementXpaths?: (limit?: number) => string[];
      };
      return target.__hyperagent_getScrollableElementXpaths?.(n) ?? [];
    }, topN);
    return xpaths;
  } catch (error) {
    console.warn('Error getting scrollable element xpaths:', error);
    return [];
  }
}

/**
 * Find backend node IDs for scrollable elements
 * This is called during accessibility tree extraction to mark scrollable elements
 */
export async function findScrollableElementIds(
  pageOrFrame: Page | Frame,
  client: CDPSession,
  signal?: AbortSignal,
): Promise<Set<number>> {
  const unavailable = "isClosed" in pageOrFrame
    ? pageOrFrame.isClosed()
    : pageOrFrame.isDetached();
  if (unavailable) throw new Error("Cannot observe a closed page or detached frame");
  // A missing node is handled by the resolver; transport/cleanup failures
  // must reach the provider instead of masquerading as an empty result.
  return resolveScrollableBackendIds(client, signal);
}

/**
 * Decorate a role string with "scrollable" prefix if the element is scrollable
 */
export function decorateRoleIfScrollable(
  role: string,
  backendNodeId: number | undefined,
  scrollableIds: Set<number>
): string {
  if (backendNodeId !== undefined && scrollableIds.has(backendNodeId)) {
    // Prepend "scrollable" to the role
    if (role && role !== 'generic' && role !== 'none') {
      return `scrollable, ${role}`;
    }
    return 'scrollable';
  }
  return role;
}
