#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { mkdir, readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { calculateProgress, formatProgress, parseTotalBytes } from "./progress";

export type Options = {
  source: string;
  destination: string;
  intervalSeconds: number;
  adbPath?: string;
  help?: boolean;
};

type DirectoryStats = { bytes: number; files: number };
type TransferResult = { exitCode: number; stdout: string; stderr: string };
type TransferHandle = { done: Promise<TransferResult>; stop: () => void };

export type CopyDependencies = {
  findAdb: (path?: string) => string;
  ensureEmptyDestination: (path: string) => Promise<void>;
  isDeviceReady: (adb: string) => Promise<boolean>;
  getTotalBytes: (adb: string, source: string) => Promise<number | null>;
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
  -d, --destination PATH        Local destination; it must be empty

Options:
      --adb PATH                ADB executable or command on PATH (default: adb on PATH or ADB_PATH)
      --interval-seconds N      Progress update interval (default: 5)
  -h, --help                    Show this help`;

export function parseOptions(args: string[]): Options {
  const options: Options = { source: "", destination: "", intervalSeconds: 5 };
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === "-h" || key === "--help") return { ...options, help: true };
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
  options.destination = resolve(options.destination);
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
  getTotalBytes: async (adb, source) => {
    const result = Bun.spawnSync({ cmd: [adb, "shell", "du", "-sk", source], stdout: "pipe", stderr: "ignore" });
    return result.exitCode === 0 ? parseTotalBytes(new TextDecoder().decode(result.stdout)) : null;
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
  await deps.ensureEmptyDestination(options.destination);
  if (!(await deps.isDeviceReady(adb))) throw new Error("No authorized Android device is ready.");
  const totalBytes = await deps.getTotalBytes(adb, options.source);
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
      return result.exitCode || 1;
    }
    if (interrupted) return 130;
    deps.onMessage("Copy complete.");
    return 0;
  } finally {
    process.off("SIGINT", stop);
  }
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
