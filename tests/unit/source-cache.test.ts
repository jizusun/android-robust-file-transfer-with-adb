import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { cacheDirectoryFor, decodeSourceCache, defaultSourceCachePath, encodeSourceCache, isInside } from "../../lib/source-cache";

test("chooses the cache directory for each platform", () => {
  expect(cacheDirectoryFor("win32", { LOCALAPPDATA: "win-cache" }, "home")).toBe(join("win-cache", "adb-bulk", "cache"));
  expect(cacheDirectoryFor("win32", {}, "home")).toBe(join("home", "AppData", "Local", "adb-bulk", "cache"));
  expect(cacheDirectoryFor("darwin", {}, "home")).toBe(join("home", "Library", "Caches", "adb-bulk"));
  expect(cacheDirectoryFor("linux", {}, "home")).toBe(join("home", ".cache", "adb-bulk"));
  expect(cacheDirectoryFor("linux", { XDG_CACHE_HOME: "custom" }, "home")).toBe(join("custom", "adb-bulk"));
});

test("produces a stable cache key for each source and backup", () => {
  const first = defaultSourceCachePath("cache", "backup", "/DCIM");
  expect(first).toMatch(/[a-f0-9]{64}\.json$/);
  expect(defaultSourceCachePath("cache", "backup", "/DCIM")).toBe(first);
  expect(defaultSourceCachePath("cache", "backup", "/Pictures")).not.toBe(first);
  expect(defaultSourceCachePath("cache", "other", "/DCIM")).not.toBe(first);
});

test("recognizes a backup directory and its descendants only", () => {
  const root = resolve("backup");
  expect(isInside(root, root)).toBe(true);
  expect(isInside(root, join(root, "nested", "file"))).toBe(true);
  expect(isInside(root, resolve("backup-old", "file"))).toBe(false);
});

test("round-trips a cache and rejects unrelated, invalid, or duplicate records", () => {
  const identity = { serial: "abc", source: "/remote" };
  const manifest = new Map([["file", 2], ["empty", 0]]);
  const encoded = JSON.parse(encodeSourceCache(identity, manifest));
  expect(decodeSourceCache(encoded, "source.json")).toEqual({ ...identity, format: "adb-bulk-source-v1", files: [...manifest] });
  for (const invalid of [null, {}, { ...encoded, files: [["file", -1]] }, { ...encoded, files: [["file", 2], ["file", 3]] }]) {
    expect(() => decodeSourceCache(invalid, "source.json")).toThrow("Invalid adb-bulk source cache");
  }
});
