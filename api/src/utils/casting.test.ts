import { JSDOM } from "jsdom";
import type { Page } from "puppeteer-core";
import { describe, expect, test, vi } from "vitest";
import { getPageFavicon } from "./casting.js";

function createPage(html: string, url = "https://example.com/"): Page {
  const dom = new JSDOM(html, { url, runScripts: "outside-only" });
  return {
    evaluate: vi.fn(async (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => {
      const serializedArgs = args.map((arg) => JSON.stringify(arg)).join(", ");
      return dom.window.eval(`(${fn.toString()})(${serializedArgs})`);
    }),
  } as unknown as Page;
}

describe("getPageFavicon", () => {
  test("returns null when icon link has no href or only whitespace href", async () => {
    expect(await getPageFavicon(createPage('<head><link rel="icon"></head>'))).toBeNull();
    expect(await getPageFavicon(createPage('<head><link rel="icon" href=""></head>'))).toBeNull();
    expect(
      await getPageFavicon(createPage('<head><link rel="icon" href="   "></head>')),
    ).toBeNull();
  });

  test("falls back to subsequent valid icon link when earlier icon links lack valid hrefs", async () => {
    const html = `
      <head>
        <link rel="icon">
        <link rel="icon" href="   ">
        <link rel="icon" href="javascript:alert(1)">
        <link rel="shortcut icon" href="/assets/valid.png">
      </head>
    `;
    expect(await getPageFavicon(createPage(html, "https://example.com/app/page"))).toBe(
      "https://example.com/assets/valid.png",
    );
  });

  test("matches rel icon tokens case-insensitively without matching unrelated rels", async () => {
    const upper = createPage('<head><link rel="ICON" href="/upper.ico"></head>');
    expect(await getPageFavicon(upper)).toBe("https://example.com/upper.ico");

    const mixed = createPage('<head><link rel="Shortcut Icon" href="/shortcut.ico"></head>');
    expect(await getPageFavicon(mixed)).toBe("https://example.com/shortcut.ico");

    const appleOnly = createPage('<head><link rel="apple-touch-icon" href="/apple.png"></head>');
    expect(await getPageFavicon(appleOnly)).toBeNull();
  });

  test("resolves relative, dot-segment, root-relative, protocol-relative, and base-href URLs", async () => {
    const pageUrl = "https://example.com/app/dashboard/index.html";

    expect(
      await getPageFavicon(
        createPage('<head><link rel="icon" href="icons/fav.png"></head>', pageUrl),
      ),
    ).toBe("https://example.com/app/dashboard/icons/fav.png");

    expect(
      await getPageFavicon(createPage('<head><link rel="icon" href="../fav.png"></head>', pageUrl)),
    ).toBe("https://example.com/app/fav.png");

    expect(
      await getPageFavicon(createPage('<head><link rel="icon" href="./fav.png"></head>', pageUrl)),
    ).toBe("https://example.com/app/dashboard/fav.png");

    expect(
      await getPageFavicon(createPage('<head><link rel="icon" href="/fav.png"></head>', pageUrl)),
    ).toBe("https://example.com/fav.png");

    expect(
      await getPageFavicon(
        createPage('<head><link rel="icon" href="//cdn.example.com/fav.png"></head>', pageUrl),
      ),
    ).toBe("https://cdn.example.com/fav.png");

    expect(
      await getPageFavicon(
        createPage(
          '<head><base href="https://cdn.example.com/v2/"><link rel="icon" href="fav.png"></head>',
          pageUrl,
        ),
      ),
    ).toBe("https://cdn.example.com/v2/fav.png");
  });

  test("handles opaque origins like about:blank without producing null/ or about:// URLs", async () => {
    const blankPage = createPage('<head><link rel="icon" href="/fav.png"></head>', "about:blank");
    expect(await getPageFavicon(blankPage)).toBeNull();

    const protoRelOnBlank = createPage(
      '<head><link rel="icon" href="//cdn.example.com/fav.png"></head>',
      "about:blank",
    );
    expect(await getPageFavicon(protoRelOnBlank)).toBeNull();

    const absoluteOnBlank = createPage(
      '<head><link rel="icon" href="https://cdn.example.com/fav.png"></head>',
      "about:blank",
    );
    expect(await getPageFavicon(absoluteOnBlank)).toBe("https://cdn.example.com/fav.png");
  });

  test("allows http(s) and data:image favicons while rejecting non-image data and javascript URLs", async () => {
    expect(
      await getPageFavicon(
        createPage('<head><link rel="icon" href="data:image/svg+xml,<svg></svg>"></head>'),
      ),
    ).toBe("data:image/svg+xml,<svg></svg>");

    expect(
      await getPageFavicon(
        createPage('<head><link rel="icon" href="data:text/html,hello"></head>'),
      ),
    ).toBeNull();

    expect(
      await getPageFavicon(createPage('<head><link rel="icon" href="javascript:alert(1)"></head>')),
    ).toBeNull();
  });

  test("returns null when page.evaluate throws", async () => {
    const brokenPage = {
      evaluate: vi.fn().mockRejectedValue(new Error("Execution context was destroyed")),
    } as unknown as Page;
    expect(await getPageFavicon(brokenPage)).toBeNull();
  });
});
