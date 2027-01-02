const NOT_TYPED = [
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
];

const PICKERS = ["date", "datetime-local", "month", "time", "week"];

const OTHER_CONTROLS = [
  "a[href]",
  "button",
  "select",
  "textarea",
  'input:not([type="checkbox"]):not([type="radio"])',
  ...["button", "link", "checkbox", "radio", "switch", "menuitem", "option", "tab", "textbox"].map(
    (role) => `[role="${role}"]`,
  ),
].join(", ");

const FOCUSED = `(element) => {
  if (!element.isConnected) {
    return false;
  }
  const active = element.getRootNode().activeElement || null;
  return active === element || (active !== null && active.isContentEditable && active.contains(element));
}`;

export const FOCUS = `function () {
  this.focus();
  return (${FOCUSED})(this);
}`;

export const PREPARE_EDIT = `function (replace) {
  const input = this instanceof HTMLInputElement;
  if (input && ${JSON.stringify(NOT_TYPED)}.includes(this.type)) {
    return { refused: "not_editable" };
  }
  const field = input || this instanceof HTMLTextAreaElement;
  if (replace && !field && !this.isContentEditable) {
    return { refused: "not_editable" };
  }
  if (field && this.matches(":disabled")) {
    return { refused: "disabled" };
  }
  if (field && this.readOnly) {
    return { refused: "read_only" };
  }
  if (input && ${JSON.stringify(PICKERS)}.includes(this.type)) {
    return { picker: true };
  }
  const placed = (${FOCUSED})(this);
  let end = false;
  this.focus();
  if (!this.isConnected) {
    return { refused: "detached" };
  }
  if (replace && field) {
    this.select();
  } else if (field && !placed) {
    try {
      this.setSelectionRange(this.value.length, this.value.length);
    } catch {
      end = true;
    }
  } else if (this.isContentEditable && (replace || !placed)) {
    const range = this.ownerDocument.createRange();
    range.selectNodeContents(this);
    if (!replace) {
      range.collapse(false);
    }
    const selection = this.ownerDocument.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }
  if (!(${FOCUSED})(this)) {
    return { refused: "not_focused" };
  }
  return { empty: field ? this.value === "" : this.textContent === "", end };
}`;

export const IS_SELECT = `function () {
  return this.localName === "select";
}`;

export const SET_PICKER = `function (value) {
  const before = this.value;
  this.value = value;
  if (value !== "" && this.value === "") {
    this.value = before;
    return false;
  }
  if (this.value !== before) {
    this.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    this.dispatchEvent(new Event("change", { bubbles: true }));
  }
  return true;
}`;

export const TOGGLE_INPUT = `function () {
  const toggle = (node) =>
    node instanceof HTMLInputElement && (node.type === "checkbox" || node.type === "radio") ? node : null;
  if (toggle(this)) {
    return this;
  }
  if (this instanceof HTMLLabelElement) {
    return toggle(this.control);
  }
  const inside = this.querySelectorAll('input[type="checkbox"], input[type="radio"]');
  if (inside.length === 1 && (inside[0].parentElement === this || inside[0].parentElement?.parentElement === this)) {
    return inside[0];
  }
  const label = this.closest("label");
  return label ? toggle(label.control) : null;
}`;

export const ONLY_TOGGLE = `function () {
  return this instanceof HTMLLabelElement || !this.querySelector(${JSON.stringify(OTHER_CONTROLS)});
}`;

export const INPUT_STATE = `function () {
  return { checked: this.indeterminate ? "mixed" : this.checked, radio: this.type === "radio" };
}`;

export const SELECT = `function (wanted) {
  if (!(this instanceof HTMLSelectElement)) {
    return { refused: "not_select" };
  }
  if (this.matches(":disabled")) {
    return { refused: "disabled" };
  }
  const dirty = /[\\u200B-\\u200D\\u2060\\uFEFF]|[^\\S ]|^ | $|  /;
  const tidy = (text) => {
    const str = String(text == null ? "" : text);
    return dirty.test(str)
      ? str.replace(/[\\u200B-\\u200D\\u2060\\uFEFF]/g, "").replace(/\\s+/g, " ").trim()
      : str;
  };
  const options = this.options;
  const len = options.length;
  const wantedLen = wanted.length;
  let byValue = null;
  let byLabel = null;
  let byText = null;
  let byCase = null;
  const addMapEntry = (map, key, option) => {
    const existing = map.get(key);
    if (existing === undefined) {
      map.set(key, option);
    } else if (Array.isArray(existing)) {
      existing.push(option);
    } else {
      map.set(key, [existing, option]);
    }
  };
  const ensureLabelIndexes = () => {
    byLabel = new Map();
    byText = new Map();
    for (let i = 0; i < len; i++) {
      const option = options[i];
      const label = tidy(option.label);
      addMapEntry(byLabel, label, option);
      if (option.hasAttribute("label")) {
        const text = tidy(option.text);
        if (text !== label) {
          addMapEntry(byText, text, option);
        }
      }
    }
  };
  const ensureCaseIndex = () => {
    byCase = new Map();
    for (let i = 0; i < len; i++) {
      const option = options[i];
      addMapEntry(byCase, tidy(option.label).toLowerCase(), option);
    }
  };
  const picked = [];
  const pickedSet = new Set();
  for (let w = 0; w < wantedLen; w++) {
    const value = wanted[w];
    let valMatch;
    if (byValue !== null) {
      valMatch = byValue.get(value);
    } else if (wantedLen === 1) {
      for (let i = 0; i < len; i++) {
        if (options[i].value === value) {
          valMatch = options[i];
          break;
        }
      }
    } else {
      byValue = new Map();
      for (let i = 0; i < len; i++) {
        const option = options[i];
        const optVal = option.value;
        if (!byValue.has(optVal)) {
          byValue.set(optVal, option);
        }
      }
      valMatch = byValue.get(value);
    }
    let option;
    if (valMatch !== undefined) {
      option = valMatch;
    } else {
      const target = tidy(value);
      if (wantedLen === 1) {
        let single = null;
        let count = 0;
        for (let i = 0; i < len; i++) {
          const opt = options[i];
          if (tidy(opt.label) === target || (opt.hasAttribute("label") && tidy(opt.text) === target)) {
            if (++count > 1) {
              return { ambiguous: value };
            }
            single = opt;
          }
        }
        if (count === 1) {
          option = single;
        } else {
          const lower = target.toLowerCase();
          let caseMatch = null;
          let caseCount = 0;
          for (let i = 0; i < len; i++) {
            const opt = options[i];
            if (tidy(opt.label).toLowerCase() === lower) {
              if (++caseCount > 1) {
                return { ambiguous: value };
              }
              caseMatch = opt;
            }
          }
          if (caseCount === 0) {
            const sample = [];
            const limit = len < 30 ? len : 30;
            for (let i = 0; i < limit; i++) {
              sample.push([options[i].value, tidy(options[i].label)]);
            }
            return { missing: value, options: sample };
          }
          option = caseMatch;
        }
      } else {
        if (byLabel === null) {
          ensureLabelIndexes();
        }
        const labelHit = byLabel.get(target);
        const textHit = byText.get(target);
        const labelCount = labelHit === undefined ? 0 : Array.isArray(labelHit) ? labelHit.length : 1;
        const textCount = textHit === undefined ? 0 : Array.isArray(textHit) ? textHit.length : 1;
        const matchCount = labelCount + textCount;
        if (matchCount === 1) {
          option = labelHit !== undefined ? (Array.isArray(labelHit) ? labelHit[0] : labelHit) : (Array.isArray(textHit) ? textHit[0] : textHit);
        } else if (matchCount === 0) {
          if (byCase === null) {
            ensureCaseIndex();
          }
          const caseHit = byCase.get(target.toLowerCase());
          if (caseHit === undefined) {
            const sample = [];
            const limit = len < 30 ? len : 30;
            for (let i = 0; i < limit; i++) {
              sample.push([options[i].value, tidy(options[i].label)]);
            }
            return { missing: value, options: sample };
          }
          if (Array.isArray(caseHit)) {
            return { ambiguous: value };
          }
          option = caseHit;
        } else {
          return { ambiguous: value };
        }
      }
    }
    if (option.matches(":disabled")) {
      return { blocked: value };
    }
    if (!pickedSet.has(option)) {
      pickedSet.add(option);
      picked.push(option);
    }
  }
  if (!this.multiple && picked.length > 1) {
    return { single: picked.length };
  }
  let changed = false;
  if (this.multiple) {
    for (let i = 0; i < len; i++) {
      const option = options[i];
      const want = pickedSet.has(option);
      if (option.selected !== want) {
        option.selected = want;
        changed = true;
      }
    }
  } else {
    const target = picked[0];
    if (!target.selected) {
      target.selected = true;
      changed = true;
    } else {
      for (let i = 0; i < len; i++) {
        if (options[i] !== target && options[i].selected) {
          changed = true;
          break;
        }
      }
      if (changed) {
        target.selected = true;
      }
    }
  }
  if (changed) {
    this.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    this.dispatchEvent(new Event("change", { bubbles: true }));
  }
  const selected = new Array(picked.length);
  for (let i = 0; i < picked.length; i++) {
    selected[i] = picked[i].value;
  }
  return { selected, changed };
}`;

export const SCROLL_ELEMENT = `function (dx, dy) {
  const before = [this.scrollLeft, this.scrollTop];
  this.scrollBy({ left: dx, top: dy, behavior: "instant" });
  return [...before, this.scrollLeft, this.scrollTop];
}`;

export const SCROLL_WINDOW = `function (dx, dy) {
  const before = [window.scrollX, window.scrollY];
  window.scrollBy({ left: dx, top: dy, behavior: "instant" });
  return [...before, window.scrollX, window.scrollY];
}`;
