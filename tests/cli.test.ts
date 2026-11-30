import { describe, expect, test } from "bun:test";
import { calculateProgress, formatProgress, parseTotalBytes } from "../src/progress";
import { assertEmptyDestination, parseOptions, resolveAdb, runCopy } from "../src/cli";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("progress", () => {
  test("parses Android du output", () => {
    expect(parseTotalBytes("4096\t/sdcard/DCIM\r\n")).toBe(4194304);
    expect(parseTotalBytes("not available")).toBeNull();
  });

  test("calculates percent and interval speed", () => {
    expect(calculateProgress(30 * 1024 * 1024, 100 * 1024 * 1024, 10 * 1024 * 1024, 5)).toEqual({
      bytes: 30 * 1024 * 1024,
      percent: 30,
      megabytesPerSecond: 4,
    });
  });

  test("formats useful transfer statistics", () => {
    expect(formatProgress({ bytes: 1024 ** 3, percent: 25, megabytesPerSecond: 4, files: 40, elapsedSeconds: 65 }))
      .toContain("25.0%");
    expect(formatProgress({ bytes: 1024 ** 3, percent: null, megabytesPerSecond: 4, files: 40, elapsedSeconds: 65 }))
      .toContain("1.00 GB copied");
  });
});

describe("copy safety and options", () => {
  test("refuses a nonempty destination", async () => {
    const root = await mkdtemp(join(tmpdir(), "adb-bulk-test-"));
    const file = join(root, "already-there.jpg");
    await writeFile(file, "existing");
    await expect(assertEmptyDestination(root)).rejects.toThrow("must be empty");
    await rm(root, { recursive: true, force: true });
  });

  test("accepts and creates an empty destination", async () => {
    const root = await mkdtemp(join(tmpdir(), "adb-bulk-test-"));
    const destination = join(root, "DCIM");
    await assertEmptyDestination(destination);
    await expect(mkdir(destination)).rejects.toThrow();
    await rm(root, { recursive: true, force: true });
  });

  test("parses source and destination overrides", () => {
    expect(parseOptions(["--source", "/sdcard/Pictures", "--destination", "D:/Backup"])).toMatchObject({
      source: "/sdcard/Pictures",
      destination: "D:\\Backup",
      intervalSeconds: 5,
    });
  });

  test("accepts short source and destination flags", () => {
    expect(parseOptions(["-s", "/remote", "-d", "./backup"])).toMatchObject({
      source: "/remote",
      destination: join(process.cwd(), "backup"),
    });
  });

  test("supports help without requiring transfer options", () => {
    expect(parseOptions(["--help"]).help).toBe(true);
  });

  test("requires source and destination paths", () => {
    expect(() => parseOptions([])).toThrow("--source is required");
    expect(() => parseOptions(["--source", "/sdcard/DCIM"])).toThrow("--destination is required");
  });

  test("resolves adb from PATH instead of a fixed install path", () => {
    expect(resolveAdb(undefined, undefined, (name) => name === "adb" ? "tools/adb.exe" : undefined)).toBe("tools/adb.exe");
    expect(() => resolveAdb(undefined, undefined, () => undefined)).toThrow("ADB not found");
  });

  test("runs with injected dependencies and reports progress", async () => {
    let finish!: (result: { exitCode: number; stdout: string; stderr: string }) => void;
    const done = new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve) => { finish = resolve; });
    const progress: string[] = [];
    let sleeps = 0;
    let clock = 0;
    const options = parseOptions(["--source", "/remote", "--destination", "./backup"]);

    const exitCode = await runCopy(options, {
      findAdb: () => "test-adb",
      ensureEmptyDestination: async () => {},
      isDeviceReady: async () => true,
      getTotalBytes: async () => 20 * 1024 * 1024,
      startPull: () => ({ done, stop: () => {} }),
      directoryStats: async () => ({ bytes: 10 * 1024 * 1024, files: 3 }),
      waitForPullOrInterval: async () => {
        sleeps++;
        clock += 1000;
        if (sleeps === 2) {
          finish({ exitCode: 0, stdout: "", stderr: "" });
          return true;
        }
        return false;
      },
      now: () => clock,
      onMessage: () => {},
      onProgress: (line) => progress.push(line),
    });

    expect(exitCode).toBe(0);
    expect(progress.length).toBeGreaterThan(0);
    expect(progress[0]).toContain("50.0%");
  });
});
