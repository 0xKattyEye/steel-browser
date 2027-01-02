import {
  BROWSER_INTERACTION_SOURCE,
  MAX_BROWSER_INTERACTION_TEXT_LENGTH,
} from "./browser-interaction-sanitize.js";

export interface BrowserInteractionLoggerOptions {
  bindingName: string;
  source: string;
  maxTextLength: number;
  maxScriptedEventsPerSecond: number;
}

export const MAX_SCRIPTED_EVENTS_PER_SECOND = 20;

export function installBrowserInteractionLogger(options: BrowserInteractionLoggerOptions): void {
  const { bindingName, source, maxTextLength, maxScriptedEventsPerSecond } = options;
  const steelWindow = window as unknown as Window & {
    __steelBrowserInteractionInstalled?: boolean;
    [key: string]: unknown;
  };

  if (steelWindow.__steelBrowserInteractionInstalled) return;
  Object.defineProperty(steelWindow, "__steelBrowserInteractionInstalled", {
    value: true,
    configurable: false,
    enumerable: false,
  });

  const isUnicodeWhitespace = (c: number) =>
    c === 0x00a0 ||
    c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000 ||
    c === 0xfeff;

  const compactSlow = (value: string, len: number) => {
    const limit = maxTextLength - 3;
    const stopAt = maxTextLength + 1;
    let out = "";
    let outLen = 0;
    let inSpace = false;
    let chunkStart = 0;

    for (let i = 0; i < len; i++) {
      const c = value.charCodeAt(i);
      if (c === 32 || (c >= 9 && c <= 13) || (c >= 128 && isUnicodeWhitespace(c))) {
        if (i > chunkStart) {
          const remaining = stopAt - outLen;
          const take = i - chunkStart;
          if (inSpace && outLen > 0) {
            if (remaining <= 1) {
              out += " ";
              outLen = stopAt;
              break;
            }
            const copy = take > remaining - 1 ? remaining - 1 : take;
            out += " " + value.slice(chunkStart, chunkStart + copy);
            outLen += 1 + copy;
          } else {
            const copy = take > remaining ? remaining : take;
            out += value.slice(chunkStart, chunkStart + copy);
            outLen += copy;
          }
          if (outLen >= stopAt) {
            break;
          }
        }
        chunkStart = i + 1;
        inSpace = true;
      }
    }

    if (outLen < stopAt && chunkStart < len) {
      const remaining = stopAt - outLen;
      const take = len - chunkStart;
      if (inSpace && outLen > 0) {
        const copy = take > remaining - 1 ? remaining - 1 : take;
        out += " " + value.slice(chunkStart, chunkStart + copy);
        outLen += 1 + copy;
      } else {
        const copy = take > remaining ? remaining : take;
        out += value.slice(chunkStart, chunkStart + copy);
        outLen += copy;
      }
    }

    if (outLen === 0) return undefined;
    return outLen > maxTextLength ? out.slice(0, limit) + "..." : out;
  };

  const compact = (value: unknown) => {
    if (typeof value !== "string") return undefined;
    const len = value.length;
    if (len === 0) return undefined;
    const probeLen = len <= maxTextLength ? len : maxTextLength + 1;
    let prevSpace = false;
    for (let i = 0; i < probeLen; i++) {
      const c = value.charCodeAt(i);
      if ((c - 0x21) >>> 0 <= 0x5d) {
        prevSpace = false;
        continue;
      }
      if (c === 32) {
        if (prevSpace || i === 0 || i === len - 1) {
          return compactSlow(value, len);
        }
        prevSpace = true;
        continue;
      }
      if (c >= 9 && c <= 13) {
        return compactSlow(value, len);
      }
      if (c >= 128 && isUnicodeWhitespace(c)) {
        return compactSlow(value, len);
      }
      prevSpace = false;
    }
    return len > maxTextLength ? value.slice(0, maxTextLength - 3) + "..." : value;
  };

  const hasNonWhitespace = (text: string) => {
    const len = text.length;
    for (let i = 0; i < len; i++) {
      const c = text.charCodeAt(i);
      if (c === 32 || (c >= 9 && c <= 13) || (c >= 128 && isUnicodeWhitespace(c))) {
        continue;
      }
      return true;
    }
    return false;
  };

  const directText = (element: unknown) => {
    if (!(element instanceof Element)) return undefined;

    const childNodes = element.childNodes;
    const count = childNodes.length;
    if (count === 0) return undefined;
    if (count === 1) {
      const only = childNodes[0];
      if (only.nodeType !== 3) return undefined;
      const text = only.textContent || "";
      if (!text || !hasNonWhitespace(text)) return undefined;
      return compact(text.length > maxTextLength ? " " + text.slice(0, maxTextLength) : text);
    }

    let value = "";
    for (let i = 0; i < count; i++) {
      const node = childNodes[i];
      if (node.nodeType !== 3) continue;
      const text = node.textContent || "";
      if (!text || !hasNonWhitespace(text)) continue;

      const remaining = maxTextLength - value.length;
      if (remaining <= 0) break;

      value += " " + text.slice(0, remaining);
    }

    return compact(value);
  };

  const attr = (element: unknown, name: string) => {
    if (!(element instanceof Element)) return undefined;
    return compact(element.getAttribute(name) || undefined);
  };

  const cssEscape = (value: string) => {
    if (window.CSS && typeof window.CSS.escape === "function") {
      return window.CSS.escape(value);
    }
    return String(value).replace(/[^a-zA-Z0-9_-]/g, "\\$&");
  };

  const testAttributeNames = ["data-testid", "data-test", "data-cy"];

  const testAttribute = (element: Element) => {
    for (let i = 0; i < testAttributeNames.length; i++) {
      const name = testAttributeNames[i];
      const value = compact(element.getAttribute(name) || undefined);
      if (value) return { name, value };
    }
    return undefined;
  };

  const testAttributeSelector = (testAttr: { name: string; value: string }) =>
    "[" + testAttr.name + '="' + cssEscape(testAttr.value) + '"]';

  const implicitRole = (element: Element) => {
    const tagName = element.tagName?.toLowerCase();
    if (tagName === "button") return "button";
    if (tagName === "a" && element.hasAttribute("href")) return "link";
    if (tagName === "input") {
      const type = (element.getAttribute("type") || "text").toLowerCase();
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "button" || type === "submit" || type === "reset") return "button";
      return "textbox";
    }
    if (tagName === "textarea") return "textbox";
    if (tagName === "select") return "combobox";
    if (tagName === "summary") return "button";
    return undefined;
  };

  const associatedLabel = (element: Element, rawId?: string) => {
    if (element instanceof HTMLInputElement && element.labels && element.labels.length > 0) {
      const labels = element.labels;
      let combined = "";
      for (let i = 0; i < labels.length; i++) {
        const text = labels[i].textContent;
        if (text) combined = combined ? combined + " " + text : text;
      }
      return compact(combined || undefined);
    }
    const id = rawId !== undefined ? rawId : (element as HTMLElement).id;
    if (!id) return undefined;
    try {
      const label = document.querySelector('label[for="' + cssEscape(id) + '"]');
      return compact(label?.textContent || undefined);
    } catch {
      return undefined;
    }
  };

  const labelledByText = (element: Element) => {
    const ids = attr(element, "aria-labelledby");
    if (!ids) return undefined;
    let combined = "";
    const tokenPattern = /\S+/g;
    let match = tokenPattern.exec(ids);
    while (match !== null) {
      const text = document.getElementById(match[0])?.textContent;
      if (text) combined = combined ? combined + " " + text : text;
      match = tokenPattern.exec(ids);
    }
    return compact(combined || undefined);
  };

  const meaningfulTags = new Set([
    "button",
    "a",
    "input",
    "textarea",
    "select",
    "summary",
    "label",
  ]);

  const sensitivePattern =
    /password|passwd|pwd|secret|card|cc-number|cc-csc|cc-exp|cvv|cvc|ssn|social|otp|tax/i;

  let scriptRunning = false;
  let scriptedWindowStart = 0;
  let scriptedEvents = 0;

  // A checkbox clicked by a script fires trusted input and change events, so every event until the
  // script ends counts as scripted. Call this before skipping an event.
  const isScripted = (event: Event) => {
    if (!event.isTrusted && !scriptRunning) {
      scriptRunning = true;
      queueMicrotask(() => {
        scriptRunning = false;
      });
    }
    return scriptRunning;
  };

  // Pages can dispatch thousands of events a second, so log only some of those.
  const underScriptedLimit = () => {
    const now = performance.now();
    if (now - scriptedWindowStart >= 1000) {
      scriptedWindowStart = now;
      scriptedEvents = 0;
    }
    scriptedEvents += 1;
    return scriptedEvents <= maxScriptedEventsPerSecond;
  };

  // The native property forces a style recalculation, which is too slow for scripted events.
  const isContentEditable = (element: HTMLElement) => {
    if (!scriptRunning) return element.isContentEditable;
    if (document.designMode === "on") return true;
    const host = element.closest("[contenteditable]");
    return host !== null && host.getAttribute("contenteditable")?.toLowerCase() !== "false";
  };

  const isEditableElement = (element: Element) =>
    element instanceof HTMLInputElement ||
    element instanceof HTMLTextAreaElement ||
    element instanceof HTMLSelectElement ||
    (element instanceof HTMLElement &&
      (isContentEditable(element) || element.hasAttribute("contenteditable")));

  const isMeaningfulElement = (element: unknown) => {
    if (!(element instanceof Element)) return false;
    const tagName = element.tagName.toLowerCase();
    return (
      meaningfulTags.has(tagName) ||
      element.hasAttribute("role") ||
      element.hasAttribute("aria-label") ||
      element.hasAttribute("data-testid") ||
      element.hasAttribute("data-test") ||
      element.hasAttribute("data-cy") ||
      element.hasAttribute("contenteditable")
    );
  };

  const meaningfulElementFromPath = (event: Event) => {
    const path = typeof event.composedPath === "function" ? event.composedPath() : [];
    for (let i = 0; i < path.length; i++) {
      const item = path[i];
      if (isMeaningfulElement(item)) return item as Element;
    }
    return event.target instanceof Element ? event.target : undefined;
  };

  const cssPath = (element: Element, rootTestAttr?: { name: string; value: string } | null) => {
    const parts: string[] = [];
    let current: Element | null = element;
    while (current && current.nodeType === 1 && parts.length < 5) {
      const tagName = current.tagName.toLowerCase();
      const id = current.getAttribute("id");
      if (id) {
        parts.unshift(tagName + "#" + cssEscape(id));
        break;
      }
      let part = tagName;
      const testAttr =
        current === element && rootTestAttr !== undefined ? rootTestAttr : testAttribute(current);
      if (testAttr) {
        part += testAttributeSelector(testAttr);
      } else {
        const parent = current.parentElement;
        if (parent) {
          const targetTag = current.tagName;
          let siblingCount = 0;
          let typeIndex = 0;
          for (
            let child = parent.firstElementChild;
            child !== null;
            child = child.nextElementSibling
          ) {
            if (child.tagName === targetTag) {
              siblingCount++;
              if (child === current) typeIndex = siblingCount;
            }
          }
          if (siblingCount > 1) part += ":nth-of-type(" + typeIndex + ")";
        }
      }
      parts.unshift(part);
      current = current.parentElement;
    }
    return compact(parts.join(" > "));
  };

  const targetSnapshot = (event: Event) => {
    const element = meaningfulElementFromPath(event);
    if (!(element instanceof Element)) return undefined;
    const rect = scriptRunning ? undefined : element.getBoundingClientRect();

    const rawId = element.getAttribute("id") || "";
    const id = compact(rawId || undefined);
    const name = compact(element.getAttribute("name") || undefined);
    const ariaLabel = compact(element.getAttribute("aria-label") || undefined);
    const placeholder = compact(element.getAttribute("placeholder") || undefined);
    const title = compact(element.getAttribute("title") || undefined);
    const testAttr = testAttribute(element);
    const editable = isEditableElement(element);

    let cachedDirectText: string | undefined;
    let hasDirectText = false;
    const getDirectText = () => {
      if (!hasDirectText) {
        cachedDirectText = directText(element);
        hasDirectText = true;
      }
      return cachedDirectText;
    };

    const resolvedAccessibleName =
      ariaLabel ||
      labelledByText(element) ||
      associatedLabel(element, rawId) ||
      compact(element.getAttribute("alt") || undefined) ||
      title ||
      placeholder ||
      (editable ? undefined : getDirectText());

    return {
      tagName: compact(element.tagName.toLowerCase()),
      role: compact(element.getAttribute("role") || undefined) || implicitRole(element),
      accessibleName: resolvedAccessibleName,
      text: editable ? undefined : getDirectText(),
      attributes: {
        id,
        name,
        type: compact(element.getAttribute("type") || undefined),
        href: compact(element.getAttribute("href") || undefined),
        ariaLabel,
        placeholder,
        title,
        testId: testAttr?.value,
      },
      selector: {
        id: id ? "#" + cssEscape(id) : undefined,
        testId: testAttr ? testAttributeSelector(testAttr) : undefined,
        name: name ? '[name="' + cssEscape(name) + '"]' : undefined,
        aria: ariaLabel ? '[aria-label="' + cssEscape(ariaLabel) + '"]' : undefined,
        css: cssPath(element, testAttr),
      },
      boundingBox: rect && {
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
      },
    };
  };

  const isSensitiveField = (target: unknown) => {
    if (!(target instanceof Element)) return false;
    if (target instanceof HTMLInputElement) {
      const type = target.type;
      if (type === "password" || (type && type.toLowerCase() === "password")) return true;
      const autocomplete = target.getAttribute("autocomplete");
      if (autocomplete) {
        const lower = autocomplete.toLowerCase();
        if (
          lower.startsWith("cc-") ||
          lower === "current-password" ||
          lower === "new-password" ||
          lower === "one-time-code"
        ) {
          return true;
        }
      }
    }
    const name = target.getAttribute("name");
    if (name && sensitivePattern.test(name)) return true;
    const id = (target as HTMLElement).id;
    if (id && sensitivePattern.test(id)) return true;
    const ariaLabel = target.getAttribute("aria-label");
    if (ariaLabel && sensitivePattern.test(ariaLabel)) return true;
    const placeholder = target.getAttribute("placeholder");
    if (placeholder && sensitivePattern.test(placeholder)) return true;
    for (let i = 0; i < testAttributeNames.length; i++) {
      const value = target.getAttribute(testAttributeNames[i]);
      if (value && sensitivePattern.test(value)) return true;
    }
    return false;
  };

  const valueSnapshot = (event: Event) => {
    const target = event.target;
    if (
      !(
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement
      )
    ) {
      return undefined;
    }
    const inputType =
      target instanceof HTMLInputElement ? target.type : target.tagName.toLowerCase();
    const rawValue = typeof target.value === "string" ? target.value : undefined;
    const valueLength = typeof rawValue === "string" ? rawValue.length : undefined;
    const sensitive = isSensitiveField(target);
    const checked =
      target instanceof HTMLInputElement && (target.type === "checkbox" || target.type === "radio")
        ? target.checked
        : undefined;
    return {
      inputType,
      valueLength,
      text: undefined,
      redacted: sensitive || undefined,
      checked,
    };
  };

  const emitPayload = (payload: object) => {
    const binding = steelWindow[bindingName];
    if (typeof binding !== "function") return;
    try {
      binding(JSON.stringify(payload));
    } catch {
      // Logging must never affect the page.
    }
  };

  const send = (event: Event, interaction: Record<string, unknown>) => {
    emitPayload({
      source,
      timestamp: new Date().toISOString(),
      interaction: {
        ...interaction,
        target: targetSnapshot(event),
        page: {
          url: location.href,
          title: document.title,
        },
      },
    });
  };

  // Drag detection. mousedown->mouseup with duration > 500ms (sync with
  // apps/live/src/viewer/input/input-interactions.ts dragHoldThresholdMs) or
  // movement > 8px is treated as a drag; otherwise the browser's own click
  // event fires the normal click/doubleClick path.
  const dragHoldThresholdMs = 500;
  const dragMoveThresholdPx = 8;
  let dragState: {
    startX: number;
    startY: number;
    startTime: number;
    startTargetSnapshot?: ReturnType<typeof targetSnapshot>;
    button: number;
    scripted: boolean;
  } | null = null;
  let suppressClickUntil = 0;

  document.addEventListener(
    "mousedown",
    (event) => {
      const mouseEvent = event as MouseEvent;
      const scripted = isScripted(event);
      if (scripted && !underScriptedLimit()) return;
      dragState = {
        startX: mouseEvent.clientX,
        startY: mouseEvent.clientY,
        startTime: Date.now(),
        startTargetSnapshot: targetSnapshot(mouseEvent),
        button: mouseEvent.button,
        scripted,
      };
    },
    { capture: true, passive: true },
  );

  document.addEventListener(
    "mouseup",
    (event) => {
      const mouseEvent = event as MouseEvent;
      const scripted = isScripted(event);
      const current = dragState;
      if (!current || current.scripted !== scripted) return;
      dragState = null;
      if (current.button !== mouseEvent.button) return;

      const dx = mouseEvent.clientX - current.startX;
      const dy = mouseEvent.clientY - current.startY;
      const distance = Math.hypot(dx, dy);
      const endTime = Date.now();
      const duration = endTime - current.startTime;

      if (distance <= dragMoveThresholdPx && duration <= dragHoldThresholdMs) return;

      suppressClickUntil = endTime + 50;
      emitPayload({
        source,
        timestamp: new Date(current.startTime).toISOString(),
        interaction: {
          action: "drag",
          eventType: "drag",
          target: current.startTargetSnapshot,
          endTarget: targetSnapshot(mouseEvent),
          endTimestamp: new Date(endTime).toISOString(),
          pointer: {
            startX: current.startX,
            startY: current.startY,
            endX: mouseEvent.clientX,
            endY: mouseEvent.clientY,
            button: mouseEvent.button,
          },
          page: { url: location.href, title: document.title },
        },
      });
    },
    { capture: true, passive: true },
  );

  document.addEventListener(
    "click",
    (event) => {
      const mouseEvent = event as MouseEvent;
      const scripted = isScripted(event);
      if (Date.now() < suppressClickUntil) return;
      if (scripted && !underScriptedLimit()) return;
      send(mouseEvent, {
        action: mouseEvent.detail > 1 ? "doubleClick" : "click",
        eventType: mouseEvent.type,
        pointer: {
          x: mouseEvent.clientX,
          y: mouseEvent.clientY,
          button: mouseEvent.button,
          clickCount: mouseEvent.detail,
        },
      });
    },
    { capture: true, passive: true },
  );

  const modifierKeys = new Set([
    "Shift",
    "Control",
    "Alt",
    "Meta",
    "CapsLock",
    "NumLock",
    "ScrollLock",
  ]);

  document.addEventListener(
    "keydown",
    (event) => {
      const keyboardEvent = event as KeyboardEvent;
      const scripted = isScripted(event);
      if (keyboardEvent.repeat) return;
      if (modifierKeys.has(keyboardEvent.key)) return;

      const target = keyboardEvent.target;
      const isPrintable = typeof keyboardEvent.key === "string" && keyboardEvent.key.length === 1;
      const hasModifier = keyboardEvent.ctrlKey || keyboardEvent.metaKey || keyboardEvent.altKey;
      const isEditable =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        (target instanceof HTMLElement && isContentEditable(target));

      if (isPrintable && !hasModifier && isEditable) return;
      if (scripted && !underScriptedLimit()) return;

      send(keyboardEvent, {
        action: "keyPress",
        eventType: keyboardEvent.type,
        keyboard: {
          key: keyboardEvent.key,
          code: keyboardEvent.code,
        },
      });
    },
    { capture: true, passive: true },
  );

  // Per-event emission. Sink-side collapse (logging.utils:collapseActivities)
  // merges consecutive input/change events on the same target into the latest
  // value, so source-level debouncing is unnecessary and only loses precision.
  document.addEventListener(
    "input",
    (event) => {
      if (isScripted(event) && !underScriptedLimit()) return;
      send(event, {
        action: "input",
        eventType: "input",
        value: valueSnapshot(event),
      });
    },
    { capture: true, passive: true },
  );

  document.addEventListener(
    "change",
    (event) => {
      if (isScripted(event) && !underScriptedLimit()) return;
      send(event, {
        action: "change",
        eventType: "change",
        value: valueSnapshot(event),
      });
    },
    { capture: true, passive: true },
  );

  document.addEventListener(
    "submit",
    (event) => {
      if (isScripted(event) && !underScriptedLimit()) return;
      send(event, {
        action: "submit",
        eventType: event.type,
      });
    },
    { capture: true, passive: true },
  );

  // Scroll: throttle to one emission per gesture (trailing edge) since the sink
  // does not currently coalesce scrolls, and raw scroll events fire at frame rate.
  // Scroll does not bubble, so capture it to include focused nested scroll containers.
  let scrollTimer: ReturnType<typeof setTimeout> | null = null;
  const scrollDebounceMs = 200;

  document.addEventListener(
    "scroll",
    () => {
      if (scrollTimer) clearTimeout(scrollTimer);
      scrollTimer = setTimeout(() => {
        scrollTimer = null;
        emitPayload({
          source,
          timestamp: new Date().toISOString(),
          interaction: {
            action: "scroll",
            eventType: "scroll",
            pointer: { x: window.scrollX, y: window.scrollY },
            page: { url: location.href, title: document.title },
          },
        });
      }, scrollDebounceMs);
    },
    { capture: true, passive: true },
  );
}

export function createBrowserInteractionScript(bindingName: string): string {
  return `(() => { const __name = (fn) => fn; (${installBrowserInteractionLogger.toString()})(${JSON.stringify(
    {
      bindingName,
      source: BROWSER_INTERACTION_SOURCE,
      maxTextLength: MAX_BROWSER_INTERACTION_TEXT_LENGTH,
      maxScriptedEventsPerSecond: MAX_SCRIPTED_EVENTS_PER_SECOND,
    },
  )}); })();`;
}
