import { join, posix } from "node:path";
import type { Progress } from "./progress";
import type { Manifest } from "./verify";

const bytesFormat = new Intl.NumberFormat("en-US");

export function bulkLayout(source: string, destination: string, contentsOnly: boolean) {
  if (contentsOnly) {
    return { remote: `${source.replace(/\/+$/, "")}/.`, target: destination, prefix: "" };
  }
  const folder = posix.basename(source);
  return { remote: source, target: join(destination, folder), prefix: folder ? `${folder}/` : "" };
}

export function formatFileList(manifest: Manifest, prefix: string): string[] {
  return [...manifest.keys()].sort().map((path) => prefix + path);
}

export function formatRsyncProgress(progress: Progress): string {
  const seconds = Math.max(0, Math.floor(progress.elapsedSeconds));
  const minutes = String(Math.floor(seconds / 60) % 60).padStart(2, "0");
  const remainder = String(seconds % 60).padStart(2, "0");
  const percent = progress.percent === null ? "--" : String(Math.floor(progress.percent));
  return `${bytesFormat.format(progress.bytes)}  ${percent}%  ${progress.megabytesPerSecond.toFixed(2)} MiB/s  ${Math.floor(seconds / 3600)}:${minutes}:${remainder}`;
}

export function formatRsyncSummary(bytes: number, files: number, stats: boolean, dryRun: boolean): string[] {
  const lines: string[] = [];
  if (stats) {
    const verb = dryRun ? "to transfer" : "transferred";
    lines.push(`Number of regular files ${verb}: ${bytesFormat.format(files)}`);
    lines.push(`Total file size: ${bytesFormat.format(bytes)} bytes`);
  }
  lines.push(`total size is ${bytesFormat.format(bytes)}${dryRun ? " (DRY RUN)" : ""}`);
  return lines;
}
