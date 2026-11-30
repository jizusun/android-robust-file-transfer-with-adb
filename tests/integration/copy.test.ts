import { expect, mock, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseOptions } from "../../lib/cli";
import { runCopy } from "../../lib/copy";

async function withDestination(run: (destination: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "adb-bulk-integration-"));
  try {
    await run(join(root, "backup"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function fakeAdb(exitCode = 0) {
  const messages: string[] = [];
  const progress: string[] = [];
  let clock = 0;
  const startPull = mock((_adb: string, _source: string, destination: string) => ({
    done: writeFile(join(destination, "sample.bin"), Buffer.alloc(1024)).then(() => ({
      exitCode,
      stdout: "",
      stderr: exitCode ? "transport disconnected" : "",
    })),
    stop: () => {},
  }));
  return {
    messages,
    progress,
    deps: {
      findAdb: () => "test-adb",
      isDeviceReady: mock(async () => true),
      getTotalBytes: async () => 2048,
      startPull,
      now: () => clock++ * 1000,
      onMessage: (message: string) => messages.push(message),
      onProgress: (line: string) => progress.push(line),
    },
  };
}

const options = (destination: string) => ({ source: "/remote", destination, intervalSeconds: 1 });

test("copies into a newly created directory and reports real filesystem stats", () =>
  withDestination(async (destination) => {
    const { deps, messages, progress } = fakeAdb();
    expect(await runCopy(options(destination), deps)).toBe(0);
    expect(deps.startPull).toHaveBeenCalledWith("test-adb", "/remote", destination);
    expect(await readFile(join(destination, "sample.bin"))).toHaveLength(1024);
    expect(progress.at(-1)).toMatch(/^50\.0%.*\| 1 files \|/);
    expect(messages.at(-1)).toBe("Copy complete.");
  }));

test("protects existing files and never starts a pull into a nonempty destination", () =>
  withDestination(async (destination) => {
    const { deps } = fakeAdb();
    await mkdir(destination);
    const original = join(destination, "sample.bin");
    await writeFile(original, "existing data");
    await expect(runCopy(options(destination), deps)).rejects.toThrow("Destination must be empty");
    expect(deps.startPull).not.toHaveBeenCalled();
    expect(await readFile(original, "utf8")).toBe("existing data");
  }));

test("rejects an offline device without starting a pull", () =>
  withDestination(async (destination) => {
    const { deps } = fakeAdb();
    deps.isDeviceReady.mockResolvedValue(false);
    await expect(runCopy(options(destination), deps)).rejects.toThrow("No authorized Android device");
    expect(deps.startPull).not.toHaveBeenCalled();
  }));

test("returns the ADB exit code and reports a failed transfer", () =>
  withDestination(async (destination) => {
    const { deps, messages } = fakeAdb(7);
    expect(await runCopy(options(destination), deps)).toBe(7);
    expect(messages).toContain("transport disconnected");
    expect(messages).not.toContain("Copy complete.");
  }));

test("--verify explains the baseline, bulk pull, and comparison in order", () =>
  withDestination(async (destination) => {
    const { deps, messages } = fakeAdb();
    const before = "Verification 1/3: Record Android file paths and sizes before copying.";
    const during = "Verification 2/3: Run one bulk ADB pull.";
    const after = "Verification 3/3: Compare the copied file paths and sizes with the pre-copy list.";
    expect(await runCopy({ ...options(destination), verify: true }, {
      ...deps,
      readRemoteManifest: async () => {
        expect(messages).toContain(before);
        expect(messages).not.toContain(during);
        return new Map([["sample.bin", 3]]);
      },
      startPull: (_adb, _source, folder) => {
        expect(messages).toContain(during);
        expect(messages).not.toContain(after);
        const copied = join(folder, "remote");
        const done = mkdir(copied)
          .then(() => writeFile(join(copied, "sample.bin"), "abc"))
          .then(() => ({ exitCode: 0, stdout: "", stderr: "" }));
        return { done, stop: () => {} };
      },
    })).toBe(0);
    expect(messages.filter((message) => message.startsWith("Verification "))).toEqual([before, during, after]);
    expect(messages.indexOf(after)).toBeLessThan(messages.indexOf("Verified 1 files by path and size."));
  }));

test("--verify says why the comparison was skipped if the pull fails", () =>
  withDestination(async (destination) => {
    const { deps, messages } = fakeAdb(7);
    expect(await runCopy({ ...options(destination), verify: true }, {
      ...deps, readRemoteManifest: async () => new Map([["sample.bin", 1024]]),
    })).toBe(7);
    expect(messages).toContain("Verification skipped because the ADB pull failed.");
    expect(messages.some((message) => message.startsWith("Verification 3/3"))).toBe(false);
  }));

test("preflight stops a copy when the source exceeds available space", () =>
  withDestination(async (destination) => {
    const { deps, messages } = fakeAdb();
    await expect(runCopy({ ...options(destination), preflight: true }, {
      ...deps,
      readRemoteManifest: async () => new Map([["sample.bin", 1024]]),
      availableBytes: async () => 512,
    })).rejects.toThrow("Not enough free space");
    expect(messages[0]).toContain("512 bytes available");
    expect(deps.startPull).not.toHaveBeenCalled();
  }));

test("verify-only reports differences and leaves the destination untouched", () =>
  withDestination(async (destination) => {
    const { deps, messages } = fakeAdb();
    await mkdir(destination);
    const path = join(destination, "sample.bin");
    await writeFile(path, "existing");
    expect(await runCopy({ ...options(destination), verifyOnly: true }, {
      ...deps,
      readRemoteManifest: async () => new Map([["sample.bin", 1]]),
    })).toBe(1);
    expect(messages).toContain('Size mismatch: "sample.bin" (expected 1 bytes, found 8)');
    expect(deps.startPull).not.toHaveBeenCalled();
    expect(await readFile(path, "utf8")).toBe("existing");
  }));

test("repair pulls only missing or wrong-size files and keeps local extras", () =>
  withDestination(async (destination) => {
    const { deps, messages } = fakeAdb();
    await mkdir(join(destination, "Camera"), { recursive: true });
    await writeFile(join(destination, "Camera", "matching"), "old");
    await writeFile(join(destination, "Camera", "short"), "x");
    await writeFile(join(destination, "extra"), "keep");
    const pullRepairBatch = mock(async (_adb: string, paths: string[], stage: string) => {
      expect(paths).toEqual(["/remote/Camera/missing", "/remote/Camera/short"]);
      await writeFile(join(stage, "missing"), "new");
      await writeFile(join(stage, "short"), "full");
    });
    expect(await runCopy({ ...options(destination), repair: true }, {
      ...deps,
      readRemoteManifest: async () => new Map([["Camera/matching", 3], ["Camera/missing", 3], ["Camera/short", 4]]),
      pullRepairBatch,
    })).toBe(0);
    expect(pullRepairBatch).toHaveBeenCalledTimes(1);
    expect(deps.startPull).not.toHaveBeenCalled();
    expect(await readFile(join(destination, "Camera", "matching"), "utf8")).toBe("old");
    expect(await readFile(join(destination, "Camera", "missing"), "utf8")).toBe("new");
    expect(await readFile(join(destination, "Camera", "short"), "utf8")).toBe("full");
    expect(await readFile(join(destination, "extra"), "utf8")).toBe("keep");
    expect(messages.filter((message) => message.startsWith('Scanning local folder "'))).toHaveLength(1);
    expect(messages).toContain("Rechecking 2 repaired files.");
    expect(messages.filter((message) => /^Repair \d\/4:/.test(message))).toEqual([
      "Repair 1/4: Scan Android for file paths and sizes.",
      "Repair 2/4: Compare the local file paths and sizes with the source list.",
      "Repair 3/4: Pull only missing and wrong-size files.",
      "Repair 4/4: Recheck the files just copied.",
    ]);
    expect(messages.at(-1)).toContain("Repair complete");
  }));

test("repair rejects an incomplete staged replacement and preserves the original", () =>
  withDestination(async (destination) => {
    const { deps } = fakeAdb();
    await mkdir(destination);
    const original = join(destination, "short");
    await writeFile(original, "old");
    await expect(runCopy({ ...options(destination), repair: true }, {
      ...deps,
      readRemoteManifest: async () => new Map([["short", 4]]),
      pullRepairBatch: async (_adb, _paths, stage) => { await writeFile(join(stage, "short"), "x"); },
    })).rejects.toThrow("Unexpected size");
    expect(await readFile(original, "utf8")).toBe("old");
  }));

test("repair refuses to follow a linked destination directory", () =>
  withDestination(async (destination) => {
    const { deps } = fakeAdb();
    const outside = destination + "-other";
    await mkdir(destination);
    await mkdir(outside);
    await symlink(outside, join(destination, "Camera"), "junction");
    const pullRepairBatch = mock(async () => {});
    await expect(runCopy({ ...options(destination), repair: true }, {
      ...deps,
      readRemoteManifest: async () => new Map([["Camera/file", 4]]),
      pullRepairBatch,
    })).rejects.toThrow("Unsafe destination");
    expect(pullRepairBatch).not.toHaveBeenCalled();
  }));

test("logs verification phases and both scan totals", () =>
  withDestination(async (destination) => {
    const { deps, messages } = fakeAdb();
    await mkdir(destination);
    await writeFile(join(destination, "sample.bin"), "abc");
    expect(await runCopy({ ...options(destination), verifyOnly: true }, {
      ...deps,
      readRemoteManifest: async () => {
        expect(messages.at(-1)).toBe('Scanning Android source "/remote" by path and size.');
        return new Map([["sample.bin", 3]]);
      },
    })).toBe(0);
    expect(messages).toEqual([
      'Scanning Android source "/remote" by path and size.',
      "Android source scan complete: 1 files, 3 bytes.",
      `Scanning local folder ${JSON.stringify(destination)} by path and size.`,
      'Scanning local folder: 1/1 files, 0 remaining, last scanned "sample.bin".',
      "Local folder scan complete: 1 files, 3 bytes.",
      "Comparing source and destination file lists.",
      "Verified 1 files by path and size.",
    ]);
  }));

test("reports scan progress before the Android total is known", () =>
  withDestination(async (destination) => {
    const { deps } = fakeAdb();
    await mkdir(destination);
    const { promise, resolve } = Promise.withResolvers<Map<string, number>>();
    const messages: string[] = [];
    const result = runCopy({ ...options(destination), intervalSeconds: 0.01, verifyOnly: true }, {
      ...deps,
      readRemoteManifest: (_adb, _source, onProgress) => {
        onProgress?.({ scanned: 1, last: "Camera/photo.jpg" });
        return promise;
      },
      onMessage: (message) => {
        messages.push(message);
        if (message.includes("1 files scanned, total pending")) resolve(new Map());
      },
    });
    const fallback = setTimeout(() => resolve(new Map()), 100);
    try {
      expect(await result).toBe(0);
      expect(messages).toContain('Scanning Android source: 1 files scanned, total pending, last scanned "Camera/photo.jpg".');
    } finally {
      clearTimeout(fallback);
    }
  }));

test("reads multiple local file sizes concurrently", () =>
  withDestination(async (destination) => {
    const { readLocalManifest } = await import("../../lib/verify");
    await mkdir(destination);
    await writeFile(join(destination, "a"), "aa");
    await writeFile(join(destination, "b"), "bbb");
    const { promise, resolve } = Promise.withResolvers<void>();
    let active = 0;
    let peak = 0;
    const fallback = setTimeout(resolve, 150);
    try {
      const manifest = await readLocalManifest(destination, () => {}, async (path: string) => {
        active++;
        peak = Math.max(peak, active);
        if (active === 2) resolve();
        await promise;
        active--;
        return path.endsWith("a") ? 2 : 3;
      });
      expect(peak).toBe(2);
      expect(manifest).toEqual(new Map([["a", 2], ["b", 3]]));
    } finally {
      clearTimeout(fallback);
    }
  }));

test("repair reuses an explicit source cache and refreshes it on request", () =>
  withDestination(async (destination) => {
    const { deps, messages } = fakeAdb();
    await mkdir(destination);
    await writeFile(join(destination, "sample.bin"), "abc");
    const readRemoteManifest = mock(async () => new Map([["sample.bin", 3]]));
    const repair = { ...options(destination), repair: true, sourceCache: destination + ".json" };
    const dependencies = { ...deps, readRemoteManifest, getDeviceSerial: async () => "test-serial" };
    const first = await runCopy(repair, dependencies);
    const second = await runCopy(repair, dependencies);
    expect([first, second]).toEqual([0, 0]);
    expect(readRemoteManifest).toHaveBeenCalledTimes(1);
    expect(messages.some((message) => message.includes("Using cached Android source list"))).toBe(true);
    expect(messages).toContain("Repair 1/4: Load the saved source list or scan Android to build it.");
    expect(messages).toContain("Repair 3/4: No files need copying.");
    expect(messages).toContain("Repair 4/4: The local scan already verified all source paths and sizes.");
    expect(await runCopy({ ...repair, refreshSourceCache: true }, dependencies)).toBe(0);
    expect(readRemoteManifest).toHaveBeenCalledTimes(2);
  }));

test("repair refuses to reuse a cache from a different Android device", () =>
  withDestination(async (destination) => {
    const { deps } = fakeAdb();
    await mkdir(destination);
    const readRemoteManifest = mock(async () => new Map<string, number>());
    const repair = { ...options(destination), repair: true, sourceCache: destination + ".json" };
    const dependencies = { ...deps, readRemoteManifest, getDeviceSerial: async () => "first-device" };
    expect(await runCopy(repair, dependencies)).toBe(0);
    await expect(runCopy(repair, {
      ...dependencies, getDeviceSerial: async () => "second-device",
    })).rejects.toThrow("different Android device or source");
    expect(readRemoteManifest).toHaveBeenCalledTimes(1);
  }));

test("logs the resolved default cache path before scanning the phone", () =>
  withDestination(async (destination) => {
    const { deps, messages } = fakeAdb();
    await mkdir(destination);
    const cacheDirectory = destination + "-cache";
    const repair = parseOptions(["-s", "/remote", "-d", destination, "--repair", "--source-cache"], cacheDirectory);
    expect(dirname(repair.sourceCache!)).toBe(cacheDirectory);
    const line = `Android source cache: ${repair.sourceCache}`;
    expect(await runCopy(repair, {
      ...deps,
      getDeviceSerial: async () => "test-serial",
      readRemoteManifest: async () => {
        expect(messages[0]).toBe(line);
        return new Map();
      },
    })).toBe(0);
  }));

test("rejects a cache inside the backup before scanning or creating a directory", () =>
  withDestination(async (destination) => {
    const { deps } = fakeAdb();
    await mkdir(destination);
    const readRemoteManifest = mock(async () => new Map<string, number>());
    await expect(runCopy({
      ...options(destination), repair: true, sourceCache: join(destination, "nested", "source.json"),
    }, {
      ...deps, readRemoteManifest, getDeviceSerial: async () => "test-serial",
    })).rejects.toThrow("outside the backup");
    expect(readRemoteManifest).not.toHaveBeenCalled();
    expect(await readdir(destination)).toEqual([]);
  }));

test("runs preflight against the real local filesystem and reports output", () =>
  withDestination(async (destination) => {
    const output = spyOn(console, "log").mockImplementation(() => {});
    try {
      const { deps } = fakeAdb();
      expect(await runCopy({ ...options(destination), preflight: true }, {
        findAdb: deps.findAdb,
        isDeviceReady: deps.isDeviceReady,
        startPull: deps.startPull,
        readRemoteManifest: async () => new Map([["sample.bin", 1024]]),
      })).toBe(0);
      expect(output).toHaveBeenCalledWith(expect.stringMatching(/Preflight: 1 files, 1024 bytes to copy, \d+ bytes available/));
      expect(output).toHaveBeenCalledWith(expect.stringContaining("100.0%"));
    } finally {
      output.mockRestore();
    }
  }));

test("reports mid-transfer progress and stops the child on SIGINT", () =>
  withDestination(async (destination) => {
    const { deps, progress } = fakeAdb();
    const stop = mock(() => {});
    let waits = 0;
    expect(await runCopy(options(destination), {
      ...deps,
      startPull: () => ({
        done: writeFile(join(destination, "sample.bin"), Buffer.alloc(1024))
          .then(() => ({ exitCode: 0, stdout: "", stderr: "" })),
        stop,
      }),
      waitForPullOrInterval: async (done) => {
        await done;
        if (waits++ === 0) return false;
        process.emit("SIGINT", "SIGINT");
        return true;
      },
    })).toBe(130);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(progress).toHaveLength(2);
    expect(progress[0]).toContain("50.0%");
  }));

test("reports an unexpected child-process rejection", () =>
  withDestination(async (destination) => {
    const { deps } = fakeAdb();
    await expect(runCopy(options(destination), {
      ...deps,
      startPull: () => ({ done: Promise.reject(new Error("could not read child output")), stop: () => {} }),
    })).rejects.toThrow("could not read child output");
  }));

test("uses the real timer to report progress before a slow transfer finishes", () =>
  withDestination(async (destination) => {
    const { deps, progress } = fakeAdb();
    const pending = Promise.withResolvers<{ exitCode: number; stdout: string; stderr: string }>();
    await mkdir(destination);
    const fallback = setTimeout(() => pending.resolve({ exitCode: 7, stdout: "", stderr: "" }), 200);
    try {
      expect(await runCopy({ ...options(destination), intervalSeconds: 0.01 }, {
        ...deps,
        startPull: () => ({ done: pending.promise, stop: () => {} }),
        onProgress: (line) => {
          progress.push(line);
          pending.resolve({ exitCode: 0, stdout: "", stderr: "" });
        },
      })).toBe(0);
      expect(progress).toHaveLength(2);
    } finally {
      clearTimeout(fallback);
    }
  }));

test("reports that it is still waiting for the first Android scan record", () =>
  withDestination(async (destination) => {
    const { deps } = fakeAdb();
    await mkdir(destination);
    const scan = Promise.withResolvers<Map<string, number>>();
    const fallback = setTimeout(() => scan.resolve(new Map()), 200);
    const messages: string[] = [];
    try {
      expect(await runCopy({ ...options(destination), intervalSeconds: 0.01, verifyOnly: true }, {
        ...deps,
        readRemoteManifest: () => scan.promise,
        onMessage: (message) => {
          messages.push(message);
          if (message.startsWith("Still scanning Android source")) scan.resolve(new Map());
        },
      })).toBe(0);
      expect(messages).toContainEqual(expect.stringMatching(/^Still scanning Android source/));
    } finally {
      clearTimeout(fallback);
    }
  }));

test("reports when a repaired file changes before the final size check", () =>
  withDestination(async (destination) => {
    const { deps, messages } = fakeAdb();
    await mkdir(destination);
    expect(await runCopy({ ...options(destination), repair: true }, {
      ...deps,
      readRemoteManifest: async () => new Map([["sample.bin", 3]]),
      pullRepairBatch: async (_adb, _files, stage) => writeFile(join(stage, "sample.bin"), "abc"),
      onMessage: (message) => {
        messages.push(message);
        if (message.startsWith("Rechecking")) writeFileSync(join(destination, "sample.bin"), "changed");
      },
    })).toBe(1);
    expect(messages).toContain('Still missing or wrong size: "sample.bin"');
  }));
