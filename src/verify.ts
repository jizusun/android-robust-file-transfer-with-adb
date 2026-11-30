import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { ManifestReader } from "../lib/verify";
import type { Manifest, ReportScanProgress } from "../lib/verify";
import { shellQuote } from "./adb";

async function readRemoteRecords(stream: ReadableStream<Uint8Array>, onProgress?: ReportScanProgress): Promise<Manifest> {
  const reader = new ManifestReader();
  for await (const chunk of stream.pipeThrough(new TextDecoderStream("utf-8", { fatal: true }))) {
    const progress = reader.push(chunk);
    if (progress) onProgress?.(progress);
  }
  return reader.finish();
}

export async function readRemoteManifest(adb: string, source: string, onProgress?: ReportScanProgress): Promise<Manifest> {
  // Batch stat calls and delimit filenames with NUL so spaces and newlines survive.
  const batch = `sizes=$(stat -c %s "$@") || exit 1
set -f
for size in $sizes; do
  [ "$#" -gt 0 ] || exit 1
  printf '%s\\0%s\\0' "$size" "$1" || exit 1
  shift
done
[ "$#" -eq 0 ] || exit 1`;
  const script = `cd ${shellQuote(source)} || exit 1
find . -type f -exec sh -c ${shellQuote(batch)} sh {} +`;
  const child = Bun.spawn([adb, "shell", "-T", script], { stdout: "pipe", stderr: "pipe" });
  const records = readRemoteRecords(child.stdout, onProgress);
  const [exitCode, parsed, error] = await Promise.all([
    child.exited, Promise.allSettled([records]), new Response(child.stderr).text(),
  ]);
  if (exitCode !== 0 || error.trim()) {
    throw new Error(`Could not list source files on Android${error.trim() ? `: ${error.trim()}` : "."}`);
  }
  const [result] = parsed;
  if (result.status === "rejected") throw result.reason;
  return result.value;
}

export async function readLocalManifest(
  root: string,
  onProgress: ReportScanProgress,
): Promise<Manifest> {
  const paths: string[] = [];
  const pending = [""];
  while (pending.length) {
    const relative = pending.pop()!;
    for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile()) paths.push(path);
    }
  }
  return readLocalFileSizes(root, paths, onProgress);
}

export async function readLocalFileSizes(
  root: string,
  paths: string[],
  onProgress?: ReportScanProgress,
): Promise<Manifest> {
  const files = new Map<string, number>();
  onProgress?.({ total: paths.length, scanned: 0 });
  const concurrency = 16;
  for (let offset = 0; offset < paths.length; offset += concurrency) {
    await Promise.all(paths.slice(offset, offset + concurrency).map(async (path) => {
      files.set(path, (await stat(join(root, path))).size);
      onProgress?.({ total: paths.length, scanned: files.size, last: path });
    }));
  }
  return files;
}
