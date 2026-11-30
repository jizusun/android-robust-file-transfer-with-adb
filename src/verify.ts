import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { countFileList, ManifestReader } from "../lib/verify";
import type { FileSnapshot, Manifest, ReportScanProgress, ScanProgress } from "../lib/verify";
import { shellQuote } from "./adb";

async function readRemoteRecords(
  stream: ReadableStream<Uint8Array>,
  onProgress?: (sample: Omit<ScanProgress, "total">) => void,
): Promise<FileSnapshot> {
  const reader = new ManifestReader();
  for await (const chunk of stream.pipeThrough(new TextDecoderStream("utf-8", { fatal: true }))) {
    const progress = reader.push(chunk);
    if (progress) onProgress?.(progress);
  }
  return { sizes: reader.finish(), modificationTimes: reader.modificationTimes };
}

async function listRemotePaths(adb: string, directoryCommand: string): Promise<Uint8Array> {
  const child = Bun.spawn([adb, "shell", "-T", `${directoryCommand}\nfind . -type f -print0`], {
    stdout: "pipe", stderr: "pipe",
  });
  const [exitCode, output, error] = await Promise.all([
    child.exited, new Response(child.stdout).arrayBuffer(), Bun.readableStreamToText(child.stderr),
  ]);
  if (exitCode !== 0 || error.trim()) {
    throw new Error(`Could not list source files on Android${error.trim() ? `: ${error.trim()}` : "."}`);
  }
  return new Uint8Array(output);
}

export async function readRemoteSnapshot(adb: string, source: string, onProgress?: ReportScanProgress): Promise<FileSnapshot> {
  // Batch stat calls and delimit filenames with NUL so spaces and newlines survive.
  const batch = `sizes=$(stat -c %s:%Y "$@") || exit 1
set -f
for size in $sizes; do
  [ "$#" -gt 0 ] || exit 1
  printf '%s\\0%s\\0' "$size" "$1" || exit 1
  shift
done
[ "$#" -eq 0 ] || exit 1`;
  const directoryCommand = `cd ${shellQuote(source)} || exit 1`;
  const paths = onProgress ? await listRemotePaths(adb, directoryCommand) : undefined;
  const total = paths === undefined ? undefined : countFileList(paths);
  if (total !== undefined) onProgress?.({ total, scanned: 0 });
  if (total === 0) return { sizes: new Map(), modificationTimes: new Map() };
  const command = paths === undefined
    ? `find . -type f -exec sh -c ${shellQuote(batch)} sh {} +`
    : `xargs -0 sh -c ${shellQuote(batch)} sh`;
  const child = Bun.spawn([adb, "shell", "-T", `${directoryCommand}\n${command}`], {
    stdin: paths ?? "ignore", stdout: "pipe", stderr: "pipe",
  });
  const records = readRemoteRecords(child.stdout, (progress) => {
    if (total !== undefined) onProgress?.({ ...progress, total });
  });
  const [exitCode, parsed, error] = await Promise.all([
    child.exited, Promise.allSettled([records]), new Response(child.stderr).text(),
  ]);
  if (exitCode !== 0 || error.trim()) {
    throw new Error(`Could not list source files on Android${error.trim() ? `: ${error.trim()}` : "."}`);
  }
  const [result] = parsed;
  if (result.status === "rejected") throw result.reason;
  if (total !== undefined && result.value.sizes.size !== total) {
    throw new Error(`Android returned details for ${result.value.sizes.size} of ${total} listed files. Run the scan again.`);
  }
  return result.value;
}

export async function readRemoteManifest(adb: string, source: string, onProgress?: ReportScanProgress): Promise<Manifest> {
  return (await readRemoteSnapshot(adb, source, onProgress)).sizes;
}

export async function readLocalManifest(
  root: string,
  onProgress: ReportScanProgress,
  modificationTimes?: Map<string, number>,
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
  return readLocalFileSizes(root, paths, onProgress, modificationTimes);
}

export async function readLocalSnapshot(root: string, onProgress: ReportScanProgress): Promise<FileSnapshot> {
  const modificationTimes = new Map<string, number>();
  return { sizes: await readLocalManifest(root, onProgress, modificationTimes), modificationTimes };
}

export async function readLocalFileSizes(
  root: string,
  paths: string[],
  onProgress?: ReportScanProgress,
  modificationTimes?: Map<string, number>,
): Promise<Manifest> {
  const files = new Map<string, number>();
  onProgress?.({ total: paths.length, scanned: 0 });
  const concurrency = 16;
  for (let offset = 0; offset < paths.length; offset += concurrency) {
    await Promise.all(paths.slice(offset, offset + concurrency).map(async (path) => {
      const file = await stat(join(root, path));
      files.set(path, file.size);
      modificationTimes?.set(path, Math.floor(file.mtimeMs / 1000));
      onProgress?.({ total: paths.length, scanned: files.size, last: path });
    }));
  }
  return files;
}
