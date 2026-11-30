#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { mkdir, readdir, stat, statfs } from "node:fs/promises";
import { join, posix, resolve } from "node:path";
import { calculateProgress, formatProgress, parseTotalBytes } from "./progress";
import { compareManifests, readLocalFileSizes, readLocalManifest, readRemoteManifest, shellQuote } from "./verify";
import type { Manifest, ReportScanProgress, ScanProgress } from "./verify";
import { filesNeedingRepair, pullRepairBatch, repairFiles } from "./repair";
import { assertCacheOutsideBackup, cachedSourceManifest, defaultSourceCachePath, sourceCacheDirectory } from "./source-cache";

export type Options = {
  source: string;
  destination: string;
  intervalSeconds: number;
  adbPath?: string;
  help?: boolean;
  preflight?: boolean;
  verify?: boolean;
  verifyOnly?: boolean;
  repair?: boolean;
  sourceCache?: string;
  refreshSourceCache?: boolean;
};

type DirectoryStats = { bytes: number; files: number };
type TransferResult = { exitCode: number; stdout: string; stderr: string };
type TransferHandle = { done: Promise<TransferResult>; stop: () => void };

export type CopyDependencies = {
  findAdb: (path?: string) => string;
  ensureEmptyDestination: (path: string) => Promise<void>;
  isDeviceReady: (adb: string) => Promise<boolean>;
  getDeviceSerial: (adb: string) => Promise<string>;
  getTotalBytes: (adb: string, source: string) => Promise<number | null>;
  readRemoteManifest: typeof readRemoteManifest;
  pullRepairBatch: typeof pullRepairBatch;
  availableBytes: (destination: string) => Promise<number>;
  startPull: (adb: string, source: string, destination: string) => TransferHandle;
  directoryStats: (path: string) => Promise<DirectoryStats>;
  waitForPullOrInterval: (done: Promise<TransferResult>, milliseconds: number) => Promise<boolean>;
  now: () => number;
  onMessage: (message: string) => void;
  onProgress: (message: string) => void;
};

export const usage = `Usage: adb-bulk --source <android-path> --destination <local-path> [options]

Required:
  -s, --source PATH             Android folder to copy
  -d, --destination PATH        Empty copy destination, or existing folder for --verify-only or --repair

Options:
      --adb PATH                ADB executable or command on PATH (default: adb on PATH or ADB_PATH)
      --interval-seconds N      Progress update interval (default: 5)
      --preflight               Check source size and free disk space before copying
      --verify                  Compare file paths and sizes after copying
      --verify-only             Compare an existing folder without copying
      --repair                  Copy missing or wrong-size files into an existing folder
      --source-cache [PATH]     Save or reuse the Android file list with --repair
                                Default: a file in the application's cache directory
      --refresh-source-cache    Rescan Android and refresh the saved list
  -h, --help                    Show this help`;

export function parseOptions(args: string[], cacheDirectory = sourceCacheDirectory()): Options {
  const options: Options = { source: "", destination: "", intervalSeconds: 5 };
  let cachePath: string | null | undefined;
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === "-h" || key === "--help") return { ...options, help: true };
    if (key === "--repair") {
      options.repair = true;
      continue;
    }
    if (key === "--refresh-source-cache") {
      options.refreshSourceCache = true;
      continue;
    }
    if (key === "--source-cache") {
      const next = args[i + 1];
      cachePath = next && !next.startsWith("-") ? args[++i] : null;
      continue;
    }
    if (key === "--preflight" || key === "--verify" || key === "--verify-only") {
      if (key === "--preflight") options.preflight = true;
      else if (key === "--verify") options.verify = true;
      else options.verifyOnly = true;
      continue;
    }
    const value = args[++i];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${key}`);
    if (key === "-s" || key === "--source") options.source = value;
    else if (key === "-d" || key === "--destination") options.destination = value;
    else if (key === "--adb") options.adbPath = value;
    else if (key === "--interval-seconds") {
      options.intervalSeconds = Number(value);
      if (!Number.isFinite(options.intervalSeconds) || options.intervalSeconds < 1) {
        throw new Error("--interval-seconds must be at least 1");
      }
    } else throw new Error(`Unknown option: ${key}`);
  }
  if (!options.source) throw new Error("--source is required");
  if (!options.destination) throw new Error("--destination is required");
  if (options.verifyOnly && (options.verify || options.preflight)) {
    throw new Error("--verify-only cannot be combined with --verify or --preflight");
  }
  if (options.repair && (options.verifyOnly || options.verify || options.preflight)) {
    throw new Error("--repair cannot be combined with --verify-only, --verify, or --preflight");
  }
  if (cachePath !== undefined && !options.repair) throw new Error("--source-cache requires --repair");
  if (options.refreshSourceCache && cachePath === undefined) {
    throw new Error("--refresh-source-cache requires --source-cache");
  }
  options.destination = resolve(options.destination);
  if (cachePath !== undefined) {
    options.sourceCache = cachePath === null
      ? defaultSourceCachePath(cacheDirectory, options.destination, options.source)
      : resolve(cachePath);
  }
  return options;
}

export function resolveAdb(
  explicitPath?: string,
  environmentPath = Bun.env.ADB_PATH,
  which: (name: string) => string | undefined = (name) => Bun.which(name) ?? undefined,
): string {
  const requested = explicitPath ?? environmentPath;
  if (requested) {
    if (existsSync(requested)) return resolve(requested);
    const found = which(requested);
    if (found) return found;
    throw new Error(`ADB executable not found: ${requested}`);
  }
  const found = which("adb.exe") ?? which("adb");
  if (!found) throw new Error("ADB not found. Add Platform Tools to PATH or use --adb / ADB_PATH.");
  return found;
}

export async function assertEmptyDestination(destination: string): Promise<void> {
  try {
    const entries = await readdir(destination);
    if (entries.length) throw new Error(`Destination must be empty: ${destination}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await mkdir(destination, { recursive: true });
  }
}

async function scanDirectory(root: string): Promise<DirectoryStats> {
  let bytes = 0;
  let files = 0;
  const pending = [root];
  while (pending.length) {
    const directory = pending.pop()!;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile()) {
        bytes += (await stat(path)).size;
        files++;
      }
    }
  }
  return { bytes, files };
}

function startAdbPull(adb: string, source: string, destination: string): TransferHandle {
  const child = Bun.spawn({ cmd: [adb, "pull", "-a", source, destination], stdout: "pipe", stderr: "pipe" });
  const stdout = new Response(child.stdout).text();
  const stderr = new Response(child.stderr).text();
  const done = child.exited.then(async (exitCode) => ({ exitCode, stdout: await stdout, stderr: await stderr }));
  return { done, stop: () => child.kill() };
}

function waitForPullOrInterval(done: Promise<TransferResult>, milliseconds: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(false), milliseconds);
    done.then(
      () => { clearTimeout(timer); resolve(true); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

const defaultDependencies: CopyDependencies = {
  findAdb: resolveAdb,
  ensureEmptyDestination: assertEmptyDestination,
  isDeviceReady: async (adb) => {
    const result = Bun.spawnSync({ cmd: [adb, "get-state"], stdout: "pipe", stderr: "ignore" });
    return result.exitCode === 0 && new TextDecoder().decode(result.stdout).trim() === "device";
  },
  getDeviceSerial: async (adb) => {
    const result = Bun.spawnSync([adb, "get-serialno"], { stdout: "pipe", stderr: "pipe" });
    const serial = result.stdout.toString().trim();
    if (result.exitCode !== 0 || !serial || serial === "unknown") throw new Error("Could not identify the selected ADB device.");
    return serial;
  },
  getTotalBytes: async (adb, source) => {
    const result = Bun.spawnSync({ cmd: [adb, "shell", `du -sk ${shellQuote(source)}`], stdout: "pipe", stderr: "ignore" });
    return result.exitCode === 0 ? parseTotalBytes(new TextDecoder().decode(result.stdout)) : null;
  },
  readRemoteManifest,
  pullRepairBatch,
  availableBytes: async (destination) => {
    const { bavail, bsize } = await statfs(destination);
    return bavail * bsize;
  },
  startPull: startAdbPull,
  directoryStats: scanDirectory,
  waitForPullOrInterval,
  now: () => performance.now(),
  onMessage: (message) => console.log(message),
  onProgress: (message) => console.log(message),
};

export async function runCopy(options: Options, overrides: Partial<CopyDependencies> = {}): Promise<number> {
  const deps = { ...defaultDependencies, ...overrides };
  const adb = deps.findAdb(options.adbPath);
  if (!options.verifyOnly && !options.repair) await deps.ensureEmptyDestination(options.destination);
  if (!(await deps.isDeviceReady(adb))) throw new Error("No authorized Android device is ready.");
  const report = deps.onMessage;
  const scanSource = (progress?: ReportScanProgress) => deps.readRemoteManifest(adb, options.source, progress);
  const scanAndroid = () => scanForVerification("Android source", options.source, options.intervalSeconds, scanSource, report);
  let manifest: Manifest | undefined;
  if (options.repair && options.sourceCache) {
    await assertCacheOutsideBackup(options.sourceCache, options.destination);
    report(`Android source cache: ${options.sourceCache}`);
    report(options.refreshSourceCache
      ? "Repair 1/4: Scan Android and refresh the saved source list."
      : "Repair 1/4: Load the saved source list or scan Android to build it.");
    const serial = await deps.getDeviceSerial(adb);
    manifest = await cachedSourceManifest(options.sourceCache, { serial, source: options.source },
      options.refreshSourceCache ?? false, scanAndroid, report);
  } else if (options.verify || options.verifyOnly || options.repair) {
    if (options.verify) report("Verification 1/3: Record Android file paths and sizes before copying.");
    if (options.repair) report("Repair 1/4: Scan Android for file paths and sizes.");
    manifest = await scanAndroid();
  } else if (options.preflight) {
    manifest = await scanSource();
  }
  if (options.verifyOnly && manifest) {
    return verifyDestination(manifest, options.destination, options.intervalSeconds, report);
  }
  if (options.repair && manifest) {
    report("Repair 2/4: Compare the local file paths and sizes with the source list.");
    const scanLocal = (progress: ReportScanProgress) => readLocalManifest(options.destination, progress);
    const destination = await scanForVerification("local folder", options.destination, options.intervalSeconds, scanLocal, report);
    const paths = filesNeedingRepair(manifest, destination);
    report(`Repair plan: ${paths.length} missing or wrong-size files.`);
    if (paths.length) {
      report("Repair 3/4: Pull only missing and wrong-size files.");
      await repairFiles(adb, options.source, options.destination, manifest, paths, deps.pullRepairBatch, report);
      report("Repair 4/4: Recheck the files just copied.");
      report(`Rechecking ${paths.length} repaired files.`);
      const repaired = await readLocalFileSizes(options.destination, paths);
      const differences = paths.filter((path) => repaired.get(path) !== manifest.get(path));
      if (differences.length) {
        for (const path of differences) report(`Still missing or wrong size: ${JSON.stringify(path)}`);
        return 1;
      }
    } else {
      report("Repair 3/4: No files need copying.");
      report("Repair 4/4: The local scan already verified all source paths and sizes.");
    }
    report(`Repair complete. Verified ${manifest.size} source files by path and size.`);
    return 0;
  }
  let totalBytes: number | null;
  if (manifest) {
    totalBytes = manifestBytes(manifest);
    if (options.preflight) {
      const free = await deps.availableBytes(options.destination);
      deps.onMessage(`Preflight: ${manifest.size} files, ${totalBytes} bytes to copy, ${free} bytes available.`);
      if (free < totalBytes) throw new Error("Not enough free space to copy the source files.");
    }
  } else {
    totalBytes = await deps.getTotalBytes(adb, options.source);
  }
  if (options.verify) report("Verification 2/3: Run one bulk ADB pull.");
  const transfer = deps.startPull(adb, options.source, options.destination);
  let interrupted = false;
  const stop = () => { interrupted = true; transfer.stop(); };
  process.once("SIGINT", stop);

  const started = deps.now();
  let previousBytes = 0;
  let previousSampleAt = started;
  deps.onMessage(`Copying ${options.source} to ${options.destination}`);
  deps.onMessage("Progress and speed are approximate. Ctrl+C stops the pull; rerunning recopies files.");
  try {
    while (true) {
      const done = await deps.waitForPullOrInterval(transfer.done, options.intervalSeconds * 1000);
      if (done) break;
      const stats = await deps.directoryStats(options.destination);
      const now = deps.now();
      const progress = calculateProgress(stats.bytes, totalBytes, previousBytes, (now - previousSampleAt) / 1000);
      deps.onProgress(formatProgress({ ...progress, files: stats.files, elapsedSeconds: (now - started) / 1000 }));
      previousBytes = stats.bytes;
      previousSampleAt = now;
    }

    const result = await transfer.done;
    const stats = await deps.directoryStats(options.destination);
    const now = deps.now();
    const progress = calculateProgress(stats.bytes, totalBytes, previousBytes, (now - previousSampleAt) / 1000);
    deps.onProgress(formatProgress({ ...progress, files: stats.files, elapsedSeconds: (now - started) / 1000 }));
    if (result.exitCode !== 0) {
      const details = `${result.stderr}\n${result.stdout}`.trim().split(/\r?\n/).slice(-8).join("\n");
      if (details) deps.onMessage(details);
      deps.onMessage(`adb pull failed with exit code ${result.exitCode}.`);
      if (options.verify) report("Verification skipped because the ADB pull failed.");
      return result.exitCode || 1;
    }
    if (interrupted) return 130;
    if (options.verify && manifest) {
      report("Verification 3/3: Compare the copied file paths and sizes with the pre-copy list.");
      const copiedFolder = join(options.destination, posix.basename(options.source));
      if (await verifyDestination(manifest, copiedFolder, options.intervalSeconds, report)) return 1;
    }
    deps.onMessage("Copy complete.");
    return 0;
  } finally {
    process.off("SIGINT", stop);
  }
}

function manifestBytes(manifest: Manifest): number {
  let total = 0;
  for (const size of manifest.values()) total += size;
  return total;
}

async function scanForVerification(
  label: string,
  folder: string,
  intervalSeconds: number,
  scan: (onProgress: ReportScanProgress) => Promise<Manifest>,
  report: (message: string) => void,
): Promise<Manifest> {
  report(`Scanning ${label} ${JSON.stringify(folder)} by path and size.`);
  const started = performance.now();
  let latest: ScanProgress | undefined;
  let lastReported: ScanProgress | undefined;
  function reportProgress(finalTotal?: number) {
    if (!latest) return;
    if (finalTotal !== undefined && latest === lastReported && latest.total !== undefined) return;
    const total = finalTotal ?? latest.total;
    const scanned = finalTotal ?? latest.scanned;
    const last = latest.last;
    const file = last === undefined ? "" : `, last scanned ${JSON.stringify(last)}`;
    const count = total === undefined
      ? `${scanned} files scanned, total pending`
      : `${scanned}/${total} files, ${total - scanned} remaining`;
    report(`Scanning ${label}: ${count}${file}.`);
    lastReported = latest;
  }
  const timer = setInterval(() => {
    if (latest) return reportProgress();
    const elapsed = Math.floor((performance.now() - started) / 1000);
    report(`Still scanning ${label} (${elapsed}s elapsed).`);
  }, intervalSeconds * 1000);
  try {
    const manifest = await scan((progress) => { latest = progress; });
    reportProgress(manifest.size);
    const summary = label.charAt(0).toUpperCase() + label.slice(1);
    report(`${summary} scan complete: ${manifest.size} files, ${manifestBytes(manifest)} bytes.`);
    return manifest;
  } finally {
    clearInterval(timer);
  }
}

async function verifyDestination(
  source: Manifest,
  folder: string,
  intervalSeconds: number,
  report: (message: string) => void,
): Promise<number> {
  const destination = await scanForVerification("local folder", folder, intervalSeconds, (progress) => readLocalManifest(folder, progress), report);
  report("Comparing source and destination file lists.");
  const differences = compareManifests(source, destination);
  for (const difference of differences) report(difference);
  if (differences.length) {
    report(`Verification failed: ${differences.length} differences.`);
    return 1;
  }
  report(`Verified ${source.size} files by path and size.`);
  return 0;
}

async function main(): Promise<number> {
  const options = parseOptions(process.argv.slice(2));
  if (options.help) {
    console.log(usage);
    return 0;
  }
  return runCopy(options);
}

if (import.meta.main) {
  main().then((code) => { process.exitCode = code; }).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
