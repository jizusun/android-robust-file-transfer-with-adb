import { expect, test } from "bun:test";
import { dirname, resolve } from "node:path";
import { parseOptions as parse, usage } from "../../lib/cli";

const parseOptions = (args: string[], cacheDirectory = resolve("app-cache")) => parse(args, cacheDirectory);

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

test("equivalent parent and contents-only destinations share the default source cache", () => {
  const parent = parseOptions(["--repair", "adb:/sdcard/Download", "backup", "--source-cache"]);
  const exact = parseOptions(["--repair", "-s", "/sdcard/Download/", "-d", "backup/Download", "--source-cache"]);
  expect(parent.sourceCache).toBe(exact.sourceCache);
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

test("documents the public repair and verification flags", () => {
  expect(usage).toContain("Usage: adb-bulk");
  expect(usage).toContain("--repair");
  expect(usage).toContain("--verify-only");
});

test("accepts dry run with preflight and verification for a bulk copy", () => {
  const args = ["-s", "/remote", "-d", "backup", "--dry-run", "--preflight", "--verify"];
  expect(parseOptions(args)).toMatchObject({ dryRun: true, preflight: true, verify: true });
  expect(usage).toContain("--dry-run");
});

test("rejects dry run for repair or verify-only", () => {
  const args = ["-s", "/remote", "-d", "backup", "--dry-run"];
  for (const mode of ["--repair", "--verify-only"]) {
    expect(() => parseOptions([...args, mode])).toThrow("--dry-run is for bulk copy");
  }
});

test("accepts rsync-style paths, short flags, and options after the paths", () => {
  expect(parseOptions(["-avn", "adb:/sdcard/Download/", "backup", "--info=progress2", "--stats"]))
    .toMatchObject({
      source: "/sdcard/Download/", destination: resolve("backup"),
      rsyncStyle: true, contentsOnly: true, verbose: true, dryRun: true, progress: true, stats: true,
    });
  expect(parseOptions(["-r", "--", "/sdcard/Download", "-backup"]))
    .toMatchObject({ source: "/sdcard/Download", destination: resolve("-backup"), rsyncStyle: true });
  expect(parseOptions(["-a", "--verbose", "--progress", "-s", "/remote", "-d", "backup"]))
    .toMatchObject({ rsyncStyle: true, verbose: true, progress: true });
});

test("rejects unsupported rsync flags and ambiguous positional arguments", () => {
  expect(() => parseOptions(["-az", "/remote", "backup"])).toThrow("Unknown option: -z");
  expect(() => parseOptions(["/remote"])).toThrow("Expected SOURCE and DEST");
  expect(() => parseOptions(["-s", "/remote", "/other", "backup"])).toThrow("Use either SOURCE DEST or");
  expect(() => parseOptions(["host:/remote", "backup"])).toThrow("Android source must be an absolute path");
});

test("accepts rsync's size-only comparison option", () => {
  expect(parseOptions(["-avn", "--size-only", "/remote", "backup"]).sizeOnly).toBe(true);
  expect(usage).toContain("--size-only");
});

test("accepts forced bulk copy with either path syntax", () => {
  expect(parseOptions(["--force-bulk", "-a", "adb:/remote/", "backup"]))
    .toMatchObject({ forceBulk: true, contentsOnly: true, source: "/remote/" });
  expect(parseOptions(["--force-bulk", "--source", "/remote", "--destination", "backup"]).forceBulk).toBe(true);
  expect(usage).toContain("--force-bulk");
});

test("rejects options that require scanning or updating when forcing a bulk pull", () => {
  for (const flag of ["-n", "--verify", "--verify-only", "--preflight", "--repair", "--size-only", "-v", "--stats", "--info=progress2"]) {
    expect(() => parseOptions(["--force-bulk", flag, "/remote", "backup"])).toThrow("--force-bulk cannot be combined");
  }
});
