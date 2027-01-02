import { JSDOM } from "jsdom";
import { describe, expect, test } from "vitest";
import { SELECT } from "./forms.js";
import { HTML, MOUSE_HELPERS, PAGE_TEXT, urlMatches } from "./reads.js";
import { IN_SECRET, SECRET_FIELD, SECRET_MASK } from "./secrets.js";

const ORIG_SELECT = `function (wanted) {
  if (!(this instanceof HTMLSelectElement)) {
    return { refused: "not_select" };
  }
  if (this.matches(":disabled")) {
    return { refused: "disabled" };
  }
  const tidy = (text) =>
    String(text == null ? "" : text).replace(/[\\u200B-\\u200D\\u2060\\uFEFF]/g, "").replace(/\\s+/g, " ").trim();
  const options = Array.from(this.options);
  const picked = [];
  for (const value of wanted) {
    const byValue = options.filter((option) => option.value === value);
    const byLabel = options.filter((option) => tidy(option.label) === tidy(value) || tidy(option.text) === tidy(value));
    const byCase = options.filter((option) => tidy(option.label).toLowerCase() === tidy(value).toLowerCase());
    const found = byValue.length > 0 ? byValue.slice(0, 1) : byLabel.length > 0 ? byLabel : byCase;
    if (found.length === 0) {
      return { missing: value, options: options.slice(0, 30).map((option) => [option.value, tidy(option.label)]) };
    }
    if (found.length > 1) {
      return { ambiguous: value };
    }
    const option = found[0];
    if (option.matches(":disabled")) {
      return { blocked: value };
    }
    if (!picked.includes(option)) {
      picked.push(option);
    }
  }
  if (!this.multiple && picked.length > 1) {
    return { single: picked.length };
  }
  const before = options.map((option) => option.selected);
  if (this.multiple) {
    for (const option of options) {
      option.selected = picked.includes(option);
    }
  } else {
    picked[0].selected = true;
  }
  const changed = options.some((option, index) => option.selected !== before[index]);
  if (changed) {
    this.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    this.dispatchEvent(new Event("change", { bubbles: true }));
  }
  return { selected: picked.map((option) => option.value), changed };
}`;

const ORIG_HTML = `function (outer) {
  const secret = ${SECRET_FIELD};
  const mask = ${JSON.stringify(SECRET_MASK)};
  if (secret(this)) {
    return this instanceof HTMLTextAreaElement ? mask : "";
  }
  if ((${IN_SECRET})(this.parentElement)) {
    return mask;
  }
  const fields = Array.from(this.querySelectorAll("*"));
  const copy = this.cloneNode(true);
  const copies = Array.from(copy.querySelectorAll("*"));
  fields.forEach((field, index) => {
    if (!secret(field)) {
      return;
    }
    if (!(copies[index] instanceof HTMLInputElement)) {
      copies[index].textContent = mask;
    } else if (copies[index].hasAttribute("value")) {
      copies[index].setAttribute("value", mask);
    }
  });
  for (const helper of copy.querySelectorAll(${JSON.stringify(MOUSE_HELPERS)})) {
    helper.remove();
  }
  return outer ? copy.outerHTML : copy.innerHTML;
}`;

const ORIG_PAGE_TEXT = `function (text) {
  if (!document.body) {
    return false;
  }
  if ((document.body.innerText || "").includes(text)) {
    return true;
  }
  const visit = (root) => {
    for (const element of root.querySelectorAll("*")) {
      const shadow = element.shadowRoot;
      if (!shadow) {
        continue;
      }
      for (const node of shadow.childNodes) {
        const shown = node.nodeType === Node.TEXT_NODE ? node.textContent : node.innerText;
        if ((shown || "").includes(text)) {
          return true;
        }
      }
      if (visit(shadow)) {
        return true;
      }
    }
    return false;
  };
  return visit(document.body);
}`;

function origUrlMatches(pattern: string, url: string): boolean {
  if (!pattern.includes("*")) {
    return url.includes(pattern);
  }
  const parts = pattern.split(/\*+/);
  const first = parts[0];
  const last = parts[parts.length - 1];
  if (!url.startsWith(first)) {
    return false;
  }
  let at = first.length;
  for (const part of parts.slice(1, -1)) {
    const found = url.indexOf(part, at);
    if (found < 0) {
      return false;
    }
    at = found + part.length;
  }
  return url.length - at >= last.length && url.endsWith(last);
}

function createDom(html = "<!doctype html><html><body></body></html>") {
  return new JSDOM(html, { runScripts: "dangerously" });
}

describe("forms SELECT differential equivalence", () => {
  test("matches original SELECT across value, label, text, case-folding, errors, and events", () => {
    const dom = createDom();
    const { window } = dom;
    const optSelect = window.eval(`(${SELECT})`);
    const origSelect = window.eval(`(${ORIG_SELECT})`);

    type OptSpec = {
      value?: string;
      text?: string;
      label?: string;
      disabled?: boolean;
      selected?: boolean;
    };

    function buildSelect(multiple: boolean, specs: OptSpec[], disabled = false) {
      const sel = window.document.createElement("select");
      sel.multiple = multiple;
      if (disabled) sel.disabled = true;
      for (const s of specs) {
        const opt = window.document.createElement("option");
        if (s.value !== undefined) opt.value = s.value;
        if (s.text !== undefined) opt.textContent = s.text;
        if (s.label !== undefined) opt.setAttribute("label", s.label);
        if (s.disabled) opt.disabled = true;
        if (s.selected) opt.selected = true;
        sel.appendChild(opt);
      }
      return sel;
    }

    const baseSpecs: OptSpec[] = [
      { value: "v1", text: "Alpha", label: "Label One" },
      { value: "v2", text: "Beta\u200B  Option", label: "Same Label" },
      { value: "v3", text: "gamma", label: "gamma" },
      { value: "v4", text: "GAMMA", label: "GAMMA" },
      { value: "dup", text: "First Dup", label: "UniqueTextA" },
      { value: "dup", text: "Second Dup", label: "UniqueTextB" },
      { value: "v_dis", text: "Locked", label: "Locked", disabled: true },
      { value: "v_ws", text: "  leading   and\t\ntrailing  " },
      { value: "v_same", text: "Identical", label: "Identical" },
      { value: "v_mix", text: "TextTarget", label: "LabelText" },
      { value: "v_mix2", text: "LabelText", label: "OtherLabel" },
    ];

    const queries: string[][] = [
      ["v1"],
      ["v3"],
      ["dup"],
      ["Label One"],
      ["UniqueTextB"],
      ["LabelText"],
      ["Same Label"],
      ["Beta Option"],
      ["identical"],
      ["gammA"],
      ["  leading and trailing "],
      ["does-not-exist"],
      ["v1", "v2", "v1"],
      ["v1", "does-not-exist"],
      ["v1", "LabelText"],
      ["v1", "v_dis"],
      ["v1", "v3"],
      ["v2", "v_ws", "v3"],
      ["Same Label", "does-not-exist"],
      ["LabelText", "v_dis"],
    ];

    for (const multiple of [false, true]) {
      for (const wanted of queries) {
        const eventsOrig: string[] = [];
        const eventsOpt: string[] = [];
        const sOrig = buildSelect(multiple, baseSpecs);
        const sOpt = buildSelect(multiple, baseSpecs);
        sOrig.addEventListener("input", () => eventsOrig.push("input"));
        sOrig.addEventListener("change", () => eventsOrig.push("change"));
        sOpt.addEventListener("input", () => eventsOpt.push("input"));
        sOpt.addEventListener("change", () => eventsOpt.push("change"));

        const rOrig = origSelect.call(sOrig, wanted);
        const rOpt = optSelect.call(sOpt, wanted);
        expect(rOpt).toEqual(rOrig);
        expect(eventsOpt).toEqual(eventsOrig);
        expect(Array.from(sOpt.options as ArrayLike<HTMLOptionElement>, (o) => o.selected)).toEqual(
          Array.from(sOrig.options as ArrayLike<HTMLOptionElement>, (o) => o.selected),
        );

        // Second identical call should report changed: false
        const rOrig2 = origSelect.call(sOrig, wanted);
        const rOpt2 = optSelect.call(sOpt, wanted);
        expect(rOpt2).toEqual(rOrig2);
        expect(eventsOpt).toEqual(eventsOrig);
      }
    }

    // Non-select and disabled select
    const div = window.document.createElement("div");
    expect(optSelect.call(div, ["a"])).toEqual(origSelect.call(div, ["a"]));
    const dis = buildSelect(false, baseSpecs, true);
    expect(optSelect.call(dis, ["v1"])).toEqual(origSelect.call(dis, ["v1"]));
  });
});

describe("reads HTML differential equivalence", () => {
  test("matches original HTML with and without secrets, contenteditable, and mouse helpers", () => {
    const dom = createDom();
    const { window } = dom;
    const optHtml = window.eval(`(${HTML})`);
    const origHtml = window.eval(`(${ORIG_HTML})`);

    const fixtures = [
      "<div><p>Plain paragraph</p><span>No inputs</span></div>",
      '<div><input type="text" value="visible"><input type="password" value="s3cr3t"><input type="password"></div>',
      '<div><textarea>top secret</textarea><div contenteditable="true">editable secret</div><div contenteditable="false">not secret</div></div>',
      `<div><div id="__cursor__"></div><puppeteer-mouse-pointer></puppeteer-mouse-pointer><input type="password" value="pw"></div>`,
      '<section><div><input type="password" value="nested"><span><puppeteer-mouse-pointer><input type="password" value="inside-helper"></puppeteer-mouse-pointer></span></div></section>',
    ];

    for (const markup of fixtures) {
      const wrapper = window.document.createElement("div");
      wrapper.innerHTML = markup;
      const root = wrapper.firstElementChild!;
      for (const outer of [true, false]) {
        expect(optHtml.call(root, outer)).toBe(origHtml.call(root, outer));
      }
    }

    // Secret element itself and child of contenteditable parent
    const pw = window.document.createElement("input");
    pw.type = "password";
    pw.value = "abc";
    expect(optHtml.call(pw, true)).toBe(origHtml.call(pw, true));

    const ta = window.document.createElement("textarea");
    ta.value = "secret-ta";
    expect(optHtml.call(ta, true)).toBe(origHtml.call(ta, true));

    const ceParent = window.document.createElement("div");
    ceParent.setAttribute("contenteditable", "true");
    const ceChild = window.document.createElement("span");
    ceChild.textContent = "inside";
    ceParent.appendChild(ceChild);
    expect(optHtml.call(ceChild, true)).toBe(origHtml.call(ceChild, true));
  });
});

describe("reads PAGE_TEXT and urlMatches differential equivalence", () => {
  test("PAGE_TEXT matches original with shadow DOM trees", () => {
    const dom = createDom("<!doctype html><html><body><div id='host'></div></body></html>");
    const { window } = dom;
    const optPageText = window.eval(`(${PAGE_TEXT})`);
    const origPageText = window.eval(`(${ORIG_PAGE_TEXT})`);

    const host = window.document.getElementById("host")!;
    const shadow = host.attachShadow({ mode: "open" });
    const inner = window.document.createElement("section");
    const nestedHost = window.document.createElement("div");
    inner.appendChild(nestedHost);
    shadow.appendChild(inner);
    const deepShadow = nestedHost.attachShadow({ mode: "open" });
    const p = window.document.createElement("p");
    p.textContent = "Hidden Shadow Needle";
    deepShadow.appendChild(p);

    for (const query of ["Missing", "Hidden Shadow Needle", "Needle"]) {
      expect(optPageText(query)).toBe(origPageText(query));
    }
  });

  test("urlMatches matches original across wildcard combinations", () => {
    const patterns = [
      "",
      "*",
      "***",
      "example.com",
      "https://example.com/*",
      "*done",
      "**done",
      "*a**",
      "a*a",
      "a***b",
      "https://*.test/done",
      "*/checkout/*",
      "*a".repeat(12) + "*b",
      "https://*.example.com/*/items/*?*",
    ];
    const urls = [
      "",
      "https://example.com/",
      "https://example.com/a/b",
      "https://a.test/done",
      "https://a.test/done?x=1",
      "https://shop.test/checkout/done",
      "a",
      "ab",
      "aa",
      "https://example.com/" + "a".repeat(80),
      "https://sub.example.com/v1/items/42?q=1",
    ];
    for (const p of patterns) {
      for (const u of urls) {
        expect(urlMatches(p, u), `pattern=${p} url=${u}`).toBe(origUrlMatches(p, u));
      }
    }
  });
});
