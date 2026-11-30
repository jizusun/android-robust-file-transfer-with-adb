import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

export type Manifest = ReadonlyMap<string, number>;
export type ScanProgress = { total: number; scanned: number; last?: string };
export type ReportScanProgress = (progress: ScanProgress) => void;

export function compareManifests(source: Manifest, destination: Manifest): string[] {
  const differences: string[] = [];
  for (const [path, expected] of source) {
    const actual = destination.get(path);
    if (actual === undefined) differences.push(`Missing: ${JSON.stringify(path)}`);
    else if (actual !== expected) {
      differences.push(`Size mismatch: ${JSON.stringify(path)} (expected ${expected} bytes, found ${actual})`);
    }
  }
  for (const path of destination.keys()) {
    if (!source.has(path)) differences.push(`Extra: ${JSON.stringify(path)}`);
  }
  return differences;
}

export function parseRemoteManifest(output: string): Manifest {
  const files = new Map<string, number>();
  if (output === "") return files;
  const fields = output.split("\0");
  if (fields.pop() !== "" || fields.length % 2 !== 0) throw new Error("Incomplete Android file list.");
  for (let i = 0; i < fields.length; i += 2) {
    addRemoteEntry(files, fields[i], fields[i + 1]);
  }
  return files;
}

function addRemoteEntry(files: Map<string, number>, sizeField: string, pathField: string): string {
  const size = Number(sizeField);
  const path = pathField.slice(2);
  if (!/^\d+$/.test(sizeField) || !Number.isSafeInteger(size) ||
      !pathField.startsWith("./") || !path || files.has(path)) {
    throw new Error("Invalid entry in Android file list.");
  }
  files.set(path, size);
  return path;
}

async function* nulFields(stream: ReadableStream<Uint8Array>) {
  let pending = "";
  for await (const chunk of stream.pipeThrough(new TextDecoderStream("utf-8", { fatal: true }))) {
    const fields = (pending + chunk).split("\0");
    pending = fields.pop()!;
    yield* fields;
  }
  if (pending) throw new Error("Incomplete Android file list.");
}

async function readRemoteRecords(stream: ReadableStream<Uint8Array>, onProgress: ReportScanProgress): Promise<Manifest> {
  const files = new Map<string, number>();
  let total: number | undefined;
  let sizeField: string | undefined;
  for await (const field of nulFields(stream)) {
    if (total === undefined) {
      total = Number(field);
      if (!/^\d+$/.test(field) || !Number.isSafeInteger(total)) {
        throw new Error("Invalid Android file count.");
      }
      onProgress({ total, scanned: 0 });
    } else if (sizeField === undefined) {
      sizeField = field;
    } else {
      const last = addRemoteEntry(files, sizeField, field);
      if (files.size > total) throw new Error("Android file count changed during the scan. Run verification again.");
      onProgress({ total, scanned: files.size, last });
      sizeField = undefined;
    }
  }
  if (total === undefined || sizeField !== undefined) throw new Error("Incomplete Android file list.");
  if (total !== files.size) throw new Error("Android file count changed during the scan. Run verification again.");
  return files;
}

export function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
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
  const countBatch = shellQuote('printf "%s\\n" "$#"');
  const countFiles = `counts=$(find . -type f -exec sh -c ${countBatch} sh {} +) || exit 1
total=0
for count in $counts; do total=$((total + count)); done
printf '%s\\0' "$total"`;
  const script = `cd ${shellQuote(source)} || exit 1
${onProgress ? countFiles : ""}
find . -type f -exec sh -c ${shellQuote(batch)} sh {} +`;
  const child = Bun.spawn([adb, "shell", "-T", script], { stdout: "pipe", stderr: "pipe" });
  const records = onProgress
    ? readRemoteRecords(child.stdout, onProgress)
    : new Response(child.stdout).text().then(parseRemoteManifest);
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

export async function readLocalManifest(root: string, onProgress: ReportScanProgress): Promise<Manifest> {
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
  const files = new Map<string, number>();
  onProgress({ total: paths.length, scanned: 0 });
  for (const path of paths) {
    files.set(path, (await stat(join(root, path))).size);
    onProgress({ total: paths.length, scanned: files.size, last: path });
  }
  return files;
}
