import { posix, resolve } from "node:path";
import { defaultSourceCachePath } from "./source-cache";
import { bulkLayout } from "./rsync-output";

export type Options = {
  source: string;
  destination: string;
  intervalSeconds: number;
  adbPath?: string;
  help?: boolean;
  preflight?: boolean;
  dryRun?: boolean;
  forceBulk?: boolean;
  verify?: boolean;
  verifyOnly?: boolean;
  repair?: boolean;
  sourceCache?: string;
  refreshSourceCache?: boolean;
  rsyncStyle?: boolean;
  contentsOnly?: boolean;
  verbose?: boolean;
  progress?: boolean;
  stats?: boolean;
  sizeOnly?: boolean;
};

export const usage = `Usage: adb-bulk [options] <android-source> <local-destination>

Paths:
  SOURCE                        Absolute Android path, optionally prefixed with adb:
  SOURCE/                       Use DEST directly in all modes
  DEST                          Local path. Without a source trailing slash, use DEST/<source name>.
  -s, --source PATH             Named alias for SOURCE
  -d, --destination PATH        Named alias for DEST

Options:
  -a, --archive                 Recursive ADB copy with timestamps and modes where supported
  -r, --recursive               Copy directories recursively (the default)
  -v, --verbose                 List planned file paths
      --progress, --info=progress2
                                Show progress for the whole copy
      --stats                   Show file count and byte totals
      --size-only               Ignore modification time when updating an existing backup
      --adb PATH                ADB executable or command on PATH (default: adb on PATH or ADB_PATH)
      --interval-seconds N      Progress update interval (default: 5)
      --preflight               Check source size and free disk space before copying
  -n, --dry-run                 Preview a bulk copy without creating folders or copying files
      --force-bulk              Overwrite with one ADB pull, without scanning or repair
      --verify                  Compare file paths and sizes after copying
      --verify-only             Compare an existing folder without copying
      --repair                  Copy missing or wrong-size files into an existing folder
      --source-cache [PATH]     Save or reuse the Android file list with --repair
                                Default: a file in the application's cache directory
      --refresh-source-cache    Rescan Android and refresh the saved list
  -h, --help                    Show this help`;

export function parseOptions(args: string[], cacheDirectory: string): Options {
  const options: Options = { source: "", destination: "", intervalSeconds: 5 };
  let cachePath: string | null | undefined;
  const paths: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === "--") {
      paths.push(...args.slice(i + 1));
      break;
    }
    if (key === "-" || !key.startsWith("-")) {
      paths.push(key);
      continue;
    }
    if (key === "--size-only") {
      options.sizeOnly = true;
      continue;
    }
    if (key === "-h" || key === "--help") return { ...options, help: true };
    if (key.startsWith("-") && !key.startsWith("--") && key !== "-s" && key !== "-d") {
      for (const flag of key.slice(1)) {
        if (flag === "v") options.verbose = true;
        else if (flag === "n") options.dryRun = true;
        else if (flag !== "a" && flag !== "r") throw new Error(`Unknown option: -${flag}`);
      }
      options.rsyncStyle = true;
      continue;
    }
    if (["--archive", "--recursive", "--verbose", "--progress", "--info=progress2", "--stats"].includes(key)) {
      options.rsyncStyle = true;
      if (key === "--verbose") options.verbose = true;
      if (key === "--progress" || key === "--info=progress2") options.progress = true;
      if (key === "--stats") options.stats = true;
      continue;
    }
    if (key === "--dry-run") {
      options.dryRun = true;
      continue;
    }
    if (key === "--force-bulk") {
      options.forceBulk = true;
      continue;
    }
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
  if (paths.length) {
    if (options.source || options.destination) throw new Error("Use either SOURCE DEST or --source and --destination.");
    if (paths.length !== 2) throw new Error("Expected SOURCE and DEST.");
    options.source = paths[0].replace(/^adb:/, "");
    if (!posix.isAbsolute(options.source)) throw new Error("Android source must be an absolute path.");
    options.destination = paths[1];
    options.rsyncStyle = true;
  }
  if (!options.source) throw new Error("--source is required");
  if (!options.destination) throw new Error("--destination is required");
  if (options.source.endsWith("/")) options.contentsOnly = true;
  if (options.forceBulk && (options.dryRun || options.preflight || options.verify || options.verifyOnly ||
      options.repair || options.sizeOnly || options.verbose || options.progress || options.stats)) {
    throw new Error("--force-bulk cannot be combined with preview, verification, repair, or custom reporting options.");
  }
  if (options.dryRun && (options.repair || options.verifyOnly)) {
    throw new Error("--dry-run is for bulk copy and cannot be combined with --repair or --verify-only");
  }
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
    const { target } = bulkLayout(options.source, options.destination, options.contentsOnly ?? false);
    options.sourceCache = cachePath === null
      ? defaultSourceCachePath(cacheDirectory, target, options.source)
      : resolve(cachePath);
  }
  return options;
}
