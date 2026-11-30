import { resolve } from "node:path";
import { runCopy } from "./copy";
import type { Options } from "./copy";
import { defaultSourceCachePath, sourceCacheDirectory } from "./source-cache";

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

export async function main(args = Bun.argv.slice(2), execute = runCopy): Promise<number> {
  const options = parseOptions(args);
  if (options.help) {
    console.log(usage);
    return 0;
  }
  return execute(options);
}
