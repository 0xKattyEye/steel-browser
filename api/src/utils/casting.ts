import { Page } from "puppeteer-core";
import { NavigationEvent } from "../types/casting.js";
import { normalizeUrl } from "./url.js";

export const navigatePage = async (
  event: NavigationEvent["event"],
  targetPage: Page,
): Promise<void> => {
  if (event.action === "back") {
    await targetPage.goBack();
  } else if (event.action === "forward") {
    await targetPage.goForward();
  } else if (event.action === "refresh") {
    await targetPage.reload();
  } else if (event.url) {
    const formattedUrl = normalizeUrl(event.url) || event.url;
    await targetPage.goto(formattedUrl);
  }
};

export const getPageTitle = async (page: Page): Promise<string> => {
  try {
    return await page.title();
  } catch (error) {
    return "Untitled";
  }
};

export const getPageFavicon = async (page: Page): Promise<string | null> => {
  try {
    return await page.evaluate(() => {
      const base = document.baseURI || window.location.href;
      const links = document.querySelectorAll("link[rel]");
      for (const link of links) {
        const relTokens = link.getAttribute("rel")?.toLowerCase().split(/\s+/) ?? [];
        if (!relTokens.includes("icon")) continue;
        const rawHref = link.getAttribute("href")?.trim();
        if (!rawHref) continue;
        try {
          const resolved = new URL(rawHref, base);
          if (
            resolved.protocol === "http:" ||
            resolved.protocol === "https:" ||
            (resolved.protocol === "data:" && rawHref.toLowerCase().startsWith("data:image/"))
          ) {
            return resolved.href;
          }
        } catch {
          continue;
        }
      }
      return null;
    });
  } catch (error) {
    return null;
  }
};
