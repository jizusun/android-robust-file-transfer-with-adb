import { lstat, mkdir, readdir, stat, statfs } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Options } from "../lib/cli";
import { calculateProgress, formatProgress, formatScanSize } from "../lib/progress";
import { filesNeedingRepair, isWindowsLongPathFailure } from "../lib/repair";
import { bulkLayout, formatFileList, formatRsyncProgress, formatRsyncSummary } from "../lib/rsync-output";
import { compareManifests, planUpdates } from "../lib/verify";
import type { FileSnapshot, Manifest, ReportScanProgress, ScanProgress } from "../lib/verify";
import { getDeviceSerial, getTotalBytes, isDeviceReady, resolveAdb, runNativeAdbPull, startAdbPull } from "./adb";
import type { TransferResult } from "./adb";
import { repairFiles } from "./repair";
import { assertCacheOutsideBackup, cachedSourceManifest } from "./source-cache";
import { readLocalFileSizes, readLocalManifest, readLocalSnapshot, readRemoteManifest, readRemoteSnapshot } from "./verify";

type DirectoryStats = { bytes: number; files: number };

async function inspectDestination(destination: string, requireEmpty = true): Promise<string> {
  try {
    const entries = await readdir(destination);
    if (requireEmpty && entries.length) throw new Error(`Destination must be empty: ${destination}`);
    return destination;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  let folder = destination;
  while (dirname(folder) !== folder) {
    folder = dirname(folder);
    try {
      if (!(await stat(folder)).isDirectory()) throw new Error(`Destination parent is not a directory: ${folder}`);
      return folder;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  throw new Error(`Could not find a destination drive for ${destination}`);
}

export async function assertEmptyDestination(destination: string): Promise<void> {
  if (await inspectDestination(destination) !== destination) await mkdir(destination, { recursive: true });
}

async function hasExistingFiles(folder: string): Promise<boolean> {
  try {
    if (!(await lstat(folder)).isDirectory()) throw new Error(`Unsafe destination directory: ${folder}`);
    return (await readdir(folder)).length > 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function assertBackupExists(target: string, contentsOnly: boolean): Promise<void> {
  try {
    if (!(await stat(target)).isDirectory()) throw new Error(`Backup path is not a directory: ${target}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const hint = contentsOnly ? "" : " If DEST is already the backup folder, add a trailing slash to SOURCE.";
    throw new Error(`Backup folder does not exist: ${target}.${hint}`);
  }
}

async function scanDirectory(root: string): Promise<DirectoryStats> {
  let bytes = 0;
  let files = 0;
  const pending = [root];
  while (pending.length) {
    const directory = pending.pop()!;
    const entries = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (directory === root && error.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) {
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
function waitForPullOrInterval(done: Promise<TransferResult>, milliseconds: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(false), milliseconds);
    done.then(
      () => { clearTimeout(timer); resolve(true); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

export async function runCopy(options: Options): Promise<number> {
  const report = console.log;
  const layout = bulkLayout(options.source, options.destination, options.contentsOnly ?? false);
  const bulk = !options.verifyOnly && !options.repair;
  if (!bulk) await assertBackupExists(layout.target, options.contentsOnly ?? false);
  const adb = resolveAdb(options.adbPath);
  if (options.forceBulk) {
    await mkdir(options.destination, { recursive: true });
    report(`Forced bulk copy: ${options.source} to ${layout.target}.`);
    return runNativeAdbPull(adb, layout.remote, options.destination, options.intervalSeconds);
  }
  const existingDirectory = bulk ? await inspectDestination(options.destination, false) : undefined;
  const update = bulk && await hasExistingFiles(layout.target);
  if (!(await isDeviceReady(adb))) throw new Error("No authorized Android device is ready.");
  if (update && existingDirectory !== undefined) return updateExistingBackup(adb, options, layout, existingDirectory);
  const scanSource = (progress?: ReportScanProgress) => readRemoteManifest(adb, options.source, progress);
  const scanAndroid = () => scanForVerification("Android source", options.source, options.intervalSeconds, scanSource, report);
  if (options.dryRun && existingDirectory !== undefined) {
    report(`Dry run: ${options.source} would be copied to ${layout.target}.`);
    const source = await scanAndroid();
    const bytes = manifestBytes(source);
    if (options.verbose) reportFileList(source, layout.prefix);
    report(`Dry run: ${source.size} files, ${bytes} bytes to copy.`);
    if (options.preflight) await checkFreeSpace(existingDirectory, source.size, bytes);
    if (options.verify) report("Verification would compare file paths and sizes after the copy.");
    if (options.rsyncStyle) for (const line of formatRsyncSummary(bytes, source.size, options.stats ?? false, true)) report(line);
    report("Dry run complete. No files were copied or directories created.");
    return 0;
  }
  let manifest: Manifest | undefined;
  if (options.repair && options.sourceCache) {
    await assertCacheOutsideBackup(options.sourceCache, layout.target);
    report(`Android source cache: ${options.sourceCache}`);
    report(options.refreshSourceCache
      ? "Repair 1/4: Scan Android and refresh the saved source list."
      : "Repair 1/4: Load the saved source list or scan Android to build it.");
    const serial = await getDeviceSerial(adb);
    manifest = await cachedSourceManifest(options.sourceCache, { serial, source: options.source },
      options.refreshSourceCache ?? false, scanAndroid, report);
  } else if (options.verify || options.verifyOnly || options.repair) {
    if (options.verify) report("Verification 1/3: Record Android file paths and sizes before copying.");
    if (options.repair) report("Repair 1/4: Scan Android for file paths and sizes.");
    manifest = await scanAndroid();
  } else if (options.preflight || options.verbose) {
    manifest = await scanSource();
  }
  if (options.verifyOnly && manifest) {
    return verifyDestination(manifest, layout.target, options.intervalSeconds, report);
  }
  if (options.repair && manifest) {
    report("Repair 2/4: Compare the local file paths and sizes with the source list.");
    const scanLocal = (progress: ReportScanProgress) => readLocalManifest(layout.target, progress);
    const destination = await scanForVerification("local folder", layout.target, options.intervalSeconds, scanLocal, report);
    const paths = filesNeedingRepair(manifest, destination);
    report(`Repair plan: ${paths.length} missing or wrong-size files.`);
    if (paths.length) {
      report("Repair 3/4: Pull only missing and wrong-size files.");
      await repairFiles(adb, options.source, layout.target, manifest, paths, report);
      report("Repair 4/4: Recheck the files just copied.");
      report(`Rechecking ${paths.length} repaired files.`);
      const repaired = await readLocalFileSizes(layout.target, paths);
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
    if (options.preflight) await checkFreeSpace(existingDirectory!, manifest.size, totalBytes);
  } else {
    totalBytes = await getTotalBytes(adb, options.source);
  }
  if (existingDirectory !== options.destination) await mkdir(options.destination, { recursive: true });
  if (options.verbose && manifest) reportFileList(manifest, layout.prefix);
  if (options.verify) report("Verification 2/3: Run one bulk ADB pull.");
  const transfer = startAdbPull(adb, layout.remote, options.destination);
  let interrupted = false;
  const stop = () => { interrupted = true; transfer.stop(); };
  process.once("SIGINT", stop);

  const started = performance.now();
  let previousBytes = 0;
  let previousSampleAt = started;
  if (!options.rsyncStyle) {
    report(`Copying ${options.source} to ${layout.target}`);
    report("Progress and speed are approximate. Ctrl+C stops the pull.");
  }
  function reportProgress(stats: DirectoryStats, now: number) {
    if (options.rsyncStyle && !options.progress) return;
    const progress = calculateProgress(stats.bytes, totalBytes, previousBytes, (now - previousSampleAt) / 1000);
    const sample = { ...progress, files: stats.files, elapsedSeconds: (now - started) / 1000 };
    report(options.rsyncStyle ? formatRsyncProgress(sample) : formatProgress(sample));
  }
  try {
    while (!options.rsyncStyle || options.progress) {
      const done = await waitForPullOrInterval(transfer.done, options.intervalSeconds * 1000);
      if (done) break;
      const stats = await scanDirectory(layout.target);
      const now = performance.now();
      reportProgress(stats, now);
      previousBytes = stats.bytes;
      previousSampleAt = now;
    }

    const result = await transfer.done;
    const stats = await scanDirectory(layout.target);
    reportProgress(stats, performance.now());
    if (result.exitCode !== 0) {
      if (!interrupted && process.platform === "win32" && isWindowsLongPathFailure(result.stderr)) {
        report("ADB hit a Windows path length limit. Continuing with an incremental copy.");
        await mkdir(layout.target, { recursive: true });
        return await updateExistingBackup(adb, options, layout, options.destination);
      }
      const details = `${result.stderr}\n${result.stdout}`.trim().split(/\r?\n/).slice(-8).join("\n");
      if (details) report(details);
      report(`adb pull failed with exit code ${result.exitCode}.`);
      if (options.verify) report("Verification skipped because the ADB pull failed.");
      return result.exitCode || 1;
    }
    if (interrupted) return 130;
    if (options.verify && manifest) {
      report("Verification 3/3: Compare the copied file paths and sizes with the pre-copy list.");
      if (await verifyDestination(manifest, layout.target, options.intervalSeconds, report)) return 1;
    }
    if (options.rsyncStyle) {
      for (const line of formatRsyncSummary(stats.bytes, stats.files, options.stats ?? false, false)) report(line);
    } else report("Copy complete.");
    return 0;
  } finally {
    process.off("SIGINT", stop);
  }
}

async function updateExistingBackup(
  adb: string, options: Options, layout: ReturnType<typeof bulkLayout>, existingDirectory: string,
): Promise<number> {
  const report = console.log;
  const method = options.sizeOnly ? "size only" : "size and modification time";
  report(`${options.dryRun ? "Dry run: " : ""}Checking ${layout.target} by ${method}.`);
  const source = await scanSnapshot("Android source", options.source, options.intervalSeconds,
    (progress) => readRemoteSnapshot(adb, options.source, progress));
  const local = await scanSnapshot("local folder", layout.target, options.intervalSeconds,
    (progress) => readLocalSnapshot(layout.target, progress));
  const planned = planUpdates(source, local, options.sizeOnly);
  const total = manifestBytes(source.sizes);
  const plannedBytes = manifestBytes(planned);
  const paths = [...planned.keys()];
  if (options.verbose) reportFileList(planned, layout.prefix);
  report(`Update plan: ${planned.size} files, ${plannedBytes} bytes to copy.`);
  if (options.preflight) await checkFreeSpace(existingDirectory, planned.size, plannedBytes);
  if (!options.dryRun && paths.length) {
    const started = performance.now();
    await repairFiles(adb, options.source, layout.target, planned, paths, report,
      options.sizeOnly ? undefined : source.modificationTimes);
    if (options.progress) {
      const elapsedSeconds = (performance.now() - started) / 1000;
      const progress = calculateProgress(plannedBytes, plannedBytes, 0, elapsedSeconds);
      report(formatRsyncProgress({ ...progress, files: planned.size, elapsedSeconds }));
    }
  }
  if (options.verify) {
    if (options.dryRun) report("Verification would compare file paths and sizes after the copy.");
    else if (await verifyDestination(source.sizes, layout.target, options.intervalSeconds, report, true)) return 1;
  }
  for (const line of formatRsyncSummary(total, planned.size, options.stats ?? false, options.dryRun ?? false)) report(line);
  return 0;
}

async function scanSnapshot(
  label: string,
  folder: string,
  intervalSeconds: number,
  scan: (progress: ReportScanProgress) => Promise<FileSnapshot>,
): Promise<FileSnapshot> {
  let modificationTimes: FileSnapshot["modificationTimes"] = new Map();
  const sizes = await scanForVerification(label, folder, intervalSeconds, async (progress) => {
    const snapshot = await scan(progress);
    modificationTimes = snapshot.modificationTimes;
    return snapshot.sizes;
  }, console.log, "path, size, and modification time");
  return { sizes, modificationTimes };
}

function reportFileList(manifest: Manifest, prefix: string): void {
  console.log("receiving file list ... done");
  for (const path of formatFileList(manifest, prefix)) console.log(path);
}

function manifestBytes(manifest: Manifest): number {
  let total = 0;
  for (const size of manifest.values()) total += size;
  return total;
}

async function checkFreeSpace(folder: string, files: number, bytes: number): Promise<void> {
  const { bavail, bsize } = await statfs(folder);
  const free = bavail * bsize;
  console.log(`Preflight: ${files} files, ${bytes} bytes to copy, ${free} bytes available.`);
  if (free < bytes) throw new Error("Not enough free space to copy the source files.");
}

async function scanForVerification(
  label: string,
  folder: string,
  intervalSeconds: number,
  scan: (onProgress: ReportScanProgress) => Promise<Manifest>,
  report: (message: string) => void,
  method = "path and size",
): Promise<Manifest> {
  report(`Scanning ${label} ${JSON.stringify(folder)} by ${method}.`);
  const started = performance.now();
  let latest: ScanProgress | undefined;
  let lastReported: ScanProgress | undefined;
  function reportProgress(finalTotal?: number) {
    if (!latest) return;
    if (finalTotal !== undefined && latest === lastReported) return;
    const total = finalTotal ?? latest.total;
    const scanned = finalTotal ?? latest.scanned;
    const last = latest.last;
    const file = last === undefined ? "" : `, last scanned ${JSON.stringify(last)}`;
    report(`Scanning ${label}: ${scanned}/${total} files, ${total - scanned} remaining${file}.`);
    lastReported = latest;
  }
  const timer = setInterval(() => {
    if (latest) return reportProgress();
    const elapsed = Math.floor((performance.now() - started) / 1000);
    report(`Listing files in ${label} (${elapsed}s elapsed).`);
  }, intervalSeconds * 1000);
  try {
    const manifest = await scan((progress) => {
      latest = progress;
      if (progress.scanned === 0) reportProgress();
    });
    reportProgress(manifest.size);
    const summary = label.charAt(0).toUpperCase() + label.slice(1);
    report(`${summary} scan complete: ${manifest.size} files, ${formatScanSize(manifestBytes(manifest))}.`);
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
  allowExtras = false,
): Promise<number> {
  const destination = await scanForVerification("local folder", folder, intervalSeconds, (progress) => readLocalManifest(folder, progress), report);
  report("Comparing source and destination file lists.");
  const differences = compareManifests(source, destination, allowExtras);
  for (const difference of differences) report(difference);
  if (differences.length) {
    report(`Verification failed: ${differences.length} differences.`);
    return 1;
  }
  report(`Verified ${source.size} files by path and size.`);
  return 0;
}
