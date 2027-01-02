import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Level } from "level";
import { afterEach, describe, expect, it } from "vitest";
import { ChromeLocalStorageReader } from "./localstorage.js";

const tempDirs: string[] = [];

afterEach(async () => {
  delete (Object.prototype as Record<string, unknown>).__steel_polluted__;
  delete (Object.prototype.toString as unknown as Record<string, unknown>).__steel_polluted__;
  delete (Object as unknown as Record<string, unknown>).__steel_polluted__;
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function encodeChromeString(value: string, encoding: "latin1" | "utf16le" = "latin1"): Buffer {
  const prefix = encoding === "utf16le" ? Buffer.from([0]) : Buffer.from([1]);
  const payload =
    encoding === "utf16le" ? Buffer.from(value, "utf16le") : Buffer.from(value, "latin1");
  return Buffer.concat([prefix, payload]);
}

function encodeRecordKey(storageKey: string, scriptKey: string): Buffer {
  return Buffer.concat([
    Buffer.from("_"),
    Buffer.from(storageKey, "utf8"),
    Buffer.from([0]),
    encodeChromeString(scriptKey, "latin1"),
  ]);
}

async function createLevelDb(entries: Array<[string, string, string]>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "steel-localstorage-"));
  tempDirs.push(dir);
  const db = new Level<Buffer, Buffer>(dir, {
    keyEncoding: "buffer",
    valueEncoding: "buffer",
  });
  try {
    await db.open();
    for (const [storageKey, scriptKey, value] of entries) {
      await db.put(
        encodeRecordKey(storageKey, scriptKey),
        encodeChromeString(value, value.includes("€") ? "utf16le" : "latin1"),
      );
    }
  } finally {
    await db.close();
  }
  return dir;
}

describe("ChromeLocalStorageReader", () => {
  it("reads normal localStorage records grouped by storage key", async () => {
    const dir = await createLevelDb([
      ["https://example.com", "theme", "dark"],
      ["https://example.com", "currency", "€100"],
      ["https://other.example", "token", "abc"],
    ]);

    const result = await ChromeLocalStorageReader.readLocalStorage(dir);

    expect(result).toEqual({
      "https://example.com": { theme: "dark", currency: "€100" },
      "https://other.example": { token: "abc" },
    });
    expect(Object.getPrototypeOf(result)).toBeNull();
    expect(Object.getPrototypeOf(result["https://example.com"])).toBeNull();
    expect(result["toString"]).toBeUndefined();
    expect(result["https://example.com"]["valueOf"]).toBeUndefined();
  });

  it("stores __proto__ script keys as own properties without mutating prototypes", async () => {
    const dir = await createLevelDb([
      ["https://example.com", "__proto__", "stored-value"],
      ["https://example.com", "normal", "ok"],
    ]);

    const result = await ChromeLocalStorageReader.readLocalStorage(dir);
    const bucket = result["https://example.com"];

    expect(Object.hasOwn(bucket, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(bucket, "__proto__")?.value).toBe("stored-value");
    expect(Object.keys(bucket)).toEqual(expect.arrayContaining(["__proto__", "normal"]));
    expect(JSON.parse(JSON.stringify(bucket))).toEqual({
      ["__proto__"]: "stored-value",
      normal: "ok",
    });
    expect(({} as Record<string, unknown>).stored_value).toBeUndefined();
  });

  it("handles __proto__ and Object.prototype property names as storage keys without prototype pollution", async () => {
    const dir = await createLevelDb([
      ["__proto__", "__steel_polluted__", "yes"],
      ["__proto__", "second", "2"],
      ["toString", "__steel_polluted__", "yes"],
      ["constructor", "__steel_polluted__", "yes"],
    ]);

    const result = await ChromeLocalStorageReader.readLocalStorage(dir);

    expect(({} as Record<string, unknown>).__steel_polluted__).toBeUndefined();
    expect(
      (Object.prototype.toString as unknown as Record<string, unknown>).__steel_polluted__,
    ).toBeUndefined();
    expect((Object as unknown as Record<string, unknown>).__steel_polluted__).toBeUndefined();

    expect(Object.hasOwn(result, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(result, "__proto__")?.value).toEqual({
      __steel_polluted__: "yes",
      second: "2",
    });
    expect(Object.hasOwn(result, "toString")).toBe(true);
    expect(result["toString"]).toEqual({ __steel_polluted__: "yes" });
    expect(Object.hasOwn(result, "constructor")).toBe(true);
    expect(result["constructor"]).toEqual({ __steel_polluted__: "yes" });
  });
});
