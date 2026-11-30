import { expect, mock, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCopy } from "../../src/cli";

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

test("reports that verification is active during a slow scan", () =>
  withDestination(async (destination) => {
    const { deps } = fakeAdb();
    await mkdir(destination);
    const { promise, resolve } = Promise.withResolvers<Map<string, number>>();
    const messages: string[] = [];
    const result = runCopy({ ...options(destination), intervalSeconds: 0.01, verifyOnly: true }, {
      ...deps,
      readRemoteManifest: (_adb, _source, onProgress) => {
        onProgress?.({ total: 3, scanned: 1, last: "Camera/photo.jpg" });
        return promise;
      },
      onMessage: (message) => {
        messages.push(message);
        if (message.includes("1/3 files, 2 remaining")) resolve(new Map());
      },
    });
    const fallback = setTimeout(() => resolve(new Map()), 100);
    try {
      expect(await result).toBe(0);
      expect(messages).toContain('Scanning Android source: 1/3 files, 2 remaining, last scanned "Camera/photo.jpg".');
    } finally {
      clearTimeout(fallback);
    }
  }));
