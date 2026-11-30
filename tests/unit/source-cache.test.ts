import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cachedSourceManifest, sourceCacheDirectory } from "../../lib/source-cache";

test("uses the platform's user cache directory and honors overrides", () => {
  expect(sourceCacheDirectory("win32", { LOCALAPPDATA: "win-cache" }, "home")).toBe(join("win-cache", "adb-bulk", "cache"));
  expect(sourceCacheDirectory("win32", {}, "home")).toBe(join("home", "AppData", "Local", "adb-bulk", "cache"));
  expect(sourceCacheDirectory("darwin", {}, "home")).toBe(join("home", "Library", "Caches", "adb-bulk"));
  expect(sourceCacheDirectory("linux", {}, "home")).toBe(join("home", ".cache", "adb-bulk"));
  expect(sourceCacheDirectory("linux", { XDG_CACHE_HOME: "custom" }, "home")).toBe(join("custom", "adb-bulk"));
});

test("protects directories and unrelated files from being overwritten as caches", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "adb-bulk-cache-test-"));
  try {
    const load = (path: string) => cachedSourceManifest(path, { serial: "test", source: "/remote" },
      true, async () => { throw new Error("Unexpected source scan"); }, () => {});
    await expect(load(temporary)).rejects.toThrow("not a regular file");
    const unrelated = join(temporary, "unrelated.json");
    await writeFile(unrelated, "{}");
    await expect(load(unrelated)).rejects.toThrow("Invalid adb-bulk source cache");
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
