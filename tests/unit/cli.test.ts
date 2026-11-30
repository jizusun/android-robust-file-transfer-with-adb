import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { parseOptions, resolveAdb } from "../../src/cli";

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
