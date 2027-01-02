import type { Page } from "puppeteer-core";
import { IN_SECRET, SECRET_FIELD, SECRET_MASK } from "./secrets.js";

export const MOUSE_HELPERS = "#__cursor__, puppeteer-mouse-pointer";

export const TEXT = `function () {
  if ((${IN_SECRET})(this)) {
    return ${JSON.stringify(SECRET_MASK)};
  }
  return typeof this.innerText === "string" ? this.innerText : this.textContent || "";
}`;

export const HTML = `function (outer) {
  const secret = ${SECRET_FIELD};
  const mask = ${JSON.stringify(SECRET_MASK)};
  if (secret(this)) {
    return this instanceof HTMLTextAreaElement ? mask : "";
  }
  if ((${IN_SECRET})(this.parentElement)) {
    return mask;
  }
  const pathOf = (node) => {
    const path = [];
    while (node !== this) {
      const parent = node.parentElement;
      const siblings = parent.children;
      let idx = siblings.length - 1;
      while (idx >= 0 && siblings[idx] !== node) {
        idx--;
      }
      path.push(idx);
      node = parent;
    }
    return path;
  };
  const all = this.getElementsByTagName("*");
  const len = all.length;
  let secretPaths = null;
  let helperPaths = null;
  for (let i = 0; i < len; i++) {
    const field = all[i];
    const local = field.localName;
    if (
      (local === "input" || local === "textarea" || field.hasAttribute("contenteditable")) &&
      secret(field)
    ) {
      (secretPaths || (secretPaths = [])).push(pathOf(field));
    } else if (field.id === "__cursor__" || local === "puppeteer-mouse-pointer") {
      (helperPaths || (helperPaths = [])).push(pathOf(field));
    }
  }
  if (!secretPaths && !helperPaths) {
    return outer ? this.outerHTML : this.innerHTML;
  }
  const copy = this.cloneNode(true);
  let secretCopies = null;
  if (secretPaths) {
    secretCopies = [];
    for (let i = 0; i < secretPaths.length; i++) {
      const path = secretPaths[i];
      let target = copy;
      for (let j = path.length - 1; j >= 0; j--) {
        target = target.children[path[j]];
      }
      secretCopies.push(target);
    }
  }
  let helperCopies = null;
  if (helperPaths) {
    helperCopies = [];
    for (let i = 0; i < helperPaths.length; i++) {
      const path = helperPaths[i];
      let helper = copy;
      for (let j = path.length - 1; j >= 0; j--) {
        helper = helper.children[path[j]];
      }
      helperCopies.push(helper);
    }
  }
  if (secretCopies) {
    for (let i = 0; i < secretCopies.length; i++) {
      const target = secretCopies[i];
      if (!(target instanceof HTMLInputElement)) {
        target.textContent = mask;
      } else if (target.hasAttribute("value")) {
        target.setAttribute("value", mask);
      }
    }
  }
  if (helperCopies) {
    for (let i = 0; i < helperCopies.length; i++) {
      helperCopies[i].remove();
    }
  }
  return outer ? copy.outerHTML : copy.innerHTML;
}`;

export const VALUE = `function () {
  if ((${SECRET_FIELD})(this)) {
    return { masked: true };
  }
  return { value: "value" in this ? String(this.value == null ? "" : this.value) : null };
}`;

export const ATTRIBUTE = `function (name) {
  if (name.toLowerCase() === "value" && (${SECRET_FIELD})(this)) {
    return { masked: true };
  }
  return { value: this.getAttribute(name) };
}`;

export const VISIBLE = `function () {
  const box = this.getBoundingClientRect();
  return (
    box.width > 0 &&
    box.height > 0 &&
    this.checkVisibility({ opacityProperty: true, visibilityProperty: true })
  );
}`;

export const ENABLED = `function () {
  return !(this.matches && this.matches(":disabled")) && this.getAttribute("aria-disabled") !== "true";
}`;

export const PAGE_TEXT = `function (text) {
  if (!document.body) {
    return false;
  }
  if ((document.body.innerText || "").includes(text)) {
    return true;
  }
  const visit = (root) => {
    const stack = [];
    let element = root.firstElementChild;
    while (element || stack.length > 0) {
      while (element) {
        const shadow = element.shadowRoot;
        if (shadow) {
          for (let i = 0; i < shadow.childNodes.length; i++) {
            const node = shadow.childNodes[i];
            const shown = node.nodeType === Node.TEXT_NODE ? node.textContent : node.innerText;
            if ((shown || "").includes(text)) {
              return true;
            }
          }
          if (visit(shadow)) {
            return true;
          }
        }
        if (element.firstElementChild) {
          stack.push(element);
          element = element.firstElementChild;
        } else {
          element = element.nextElementSibling;
        }
      }
      if (stack.length > 0) {
        element = stack.pop().nextElementSibling;
      }
    }
    return false;
  };
  return visit(document.body);
}`;

export const READY_STATE = `function () {
  return document.readyState;
}`;

export function urlMatches(pattern: string, url: string): boolean {
  if (!pattern.includes("*")) {
    return url.includes(pattern);
  }
  const patLen = pattern.length;
  let pos = 0;
  while (pos < patLen && pattern.charCodeAt(pos) === 42) {
    pos++;
  }
  if (pos === patLen) {
    return true;
  }
  let at = 0;
  if (pos === 0) {
    let segEnd = pattern.indexOf("*", pos);
    if (segEnd < 0) {
      return url === pattern;
    }
    if (!url.startsWith(pattern.slice(0, segEnd))) {
      return false;
    }
    at = segEnd;
    pos = segEnd;
  }
  while (pos < patLen) {
    while (pos < patLen && pattern.charCodeAt(pos) === 42) {
      pos++;
    }
    if (pos === patLen) {
      return true;
    }
    const segEnd = pattern.indexOf("*", pos);
    if (segEnd < 0) {
      const tailLen = patLen - pos;
      return url.length - at >= tailLen && url.endsWith(pattern.slice(pos));
    }
    const found = url.indexOf(pattern.slice(pos, segEnd), at);
    if (found < 0) {
      return false;
    }
    at = found + (segEnd - pos);
    pos = segEnd + 1;
  }
  return true;
}

export async function networkIdle(
  page: Page,
  quietMs: number,
  timeoutMs: number,
  stopped: () => boolean,
): Promise<boolean> {
  const controller = new AbortController();
  const timer = setInterval(() => {
    if (stopped()) {
      controller.abort();
    }
  }, 100);
  try {
    await page.waitForNetworkIdle({
      idleTime: quietMs,
      timeout: Math.max(timeoutMs, 1),
      signal: controller.signal,
    });
    return true;
  } catch (error) {
    if (controller.signal.aborted || (error as Error).name === "TimeoutError") {
      return false;
    }
    throw error;
  } finally {
    clearInterval(timer);
  }
}
