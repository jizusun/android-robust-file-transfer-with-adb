import { expect, mock, spyOn, test } from "bun:test";
import { dirname, resolve } from "node:path";
import { main, parseOptions } from "../../lib/cli";
import { resolveAdb } from "../../lib/adb";

test("parses long flags and applies the default interval", () => {
  expect(parseOptions(["--source", "/sdcard/Pictures", "--destination", "backup"])).toEqual({
    source: "/sdcard/Pictures",
    destination: resolve("backup"),
    intervalSeconds: 5,
  });
});

test("accepts short path flags and explicit ADB and interval options", () => {
  expect(parseOptions(["-s", "/remote", "-d", "my backup", "--adb", "adb-custom", "--interval-seconds", "2"])).toEqual({
    source: "/remote",
    destination: resolve("my backup"),
    adbPath: "adb-custom",
    intervalSeconds: 2,
  });
});

test("shows help without transfer arguments", () => {
  expect(parseOptions(["--help"]).help).toBe(true);
  expect(parseOptions(["-h"]).help).toBe(true);
});

test("requires both source and destination", () => {
  expect(() => parseOptions([])).toThrow("--source is required");
  expect(() => parseOptions(["--source", "/remote"])).toThrow("--destination is required");
});

test.each(["0", "NaN", "Infinity"])("rejects an invalid interval (%s)", (interval) => {
  expect(() => parseOptions(["-s", "/remote", "-d", "backup", "--interval-seconds", interval])).toThrow("--interval-seconds must be at least 1");
});

test("reports missing option values and unknown options", () => {
  expect(() => parseOptions(["--source"])).toThrow("Missing value");
  expect(() => parseOptions(["--other", "value"])).toThrow("Unknown option");
});

test("resolves ADB through PATH and reports when it is missing", () => {
  expect(resolveAdb(undefined, "", (name) => name === "adb" ? "tools/adb" : undefined)).toBe("tools/adb");
  expect(() => resolveAdb(undefined, "", () => undefined)).toThrow("ADB not found");
});

test("defaults the source cache to a stable file in the application cache directory", () => {
  const cacheDirectory = resolve("app-cache");
  const args = ["--repair", "-s", "/sdcard/DCIM", "-d", "backups/DCIM"];
  const first = parseOptions(["--source-cache", ...args], cacheDirectory).sourceCache!;
  expect(dirname(first)).toBe(cacheDirectory);
  expect(parseOptions([...args, "--source-cache"], cacheDirectory).sourceCache).toBe(first);
  expect(parseOptions([...args, "-d", "other/DCIM", "--source-cache"], cacheDirectory).sourceCache).not.toBe(first);
});

test("still accepts a custom cache path and allows refreshing the default", () => {
  const args = ["--repair", "-s", "/sdcard/DCIM", "-d", "backups/DCIM"];
  expect(parseOptions([...args, "--source-cache", "custom.json"]).sourceCache).toBe(resolve("custom.json"));
  expect(parseOptions([...args, "--source-cache", "--refresh-source-cache"])).toMatchObject({
    sourceCache: parseOptions([...args, "--source-cache"]).sourceCache,
    refreshSourceCache: true,
  });
  expect(parseOptions(args).sourceCache).toBeUndefined();
});

test("parses verification switches and rejects incompatible modes", () => {
  const args = ["-s", "/remote", "-d", "backup"];
  expect(parseOptions([...args, "--verify", "--preflight"])).toMatchObject({ verify: true, preflight: true });
  expect(parseOptions([...args, "--verify-only"]).verifyOnly).toBe(true);
  expect(() => parseOptions([...args, "--verify-only", "--verify"])).toThrow("--verify-only cannot be combined");
  expect(() => parseOptions([...args, "--repair", "--preflight"])).toThrow("--repair cannot be combined");
  expect(() => parseOptions([...args, "--source-cache"])).toThrow("--source-cache requires --repair");
  expect(() => parseOptions([...args, "--repair", "--refresh-source-cache"])).toThrow("--refresh-source-cache requires");
});

test("prints help and dispatches transfer options", async () => {
  const output = spyOn(console, "log").mockImplementation(() => {});
  try {
    const execute = mock(async () => 7);
    expect(await main(["--help"], execute)).toBe(0);
    expect(output).toHaveBeenCalledWith(expect.stringContaining("Usage: adb-bulk"));
    expect(execute).not.toHaveBeenCalled();
    expect(await main(["-s", "/remote", "-d", "backup", "--verify"], execute)).toBe(7);
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ source: "/remote", verify: true }));
  } finally {
    output.mockRestore();
  }
});
