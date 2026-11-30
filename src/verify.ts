import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

export type Manifest = ReadonlyMap<string, number>;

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
    const size = Number(fields[i]);
    const path = fields[i + 1].slice(2);
    if (!/^\d+$/.test(fields[i]) || !Number.isSafeInteger(size) ||
        !fields[i + 1].startsWith("./") || !path || files.has(path)) {
      throw new Error("Invalid entry in Android file list.");
    }
    files.set(path, size);
  }
  return files;
}

export function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export async function readRemoteManifest(adb: string, source: string): Promise<Manifest> {
  // Batch stat calls and delimit filenames with NUL so spaces and newlines survive.
  const batch = `sizes=$(stat -c %s "$@") || exit 1
set -f
for size in $sizes; do
  [ "$#" -gt 0 ] || exit 1
  printf '%s\\0%s\\0' "$size" "$1" || exit 1
  shift
done
[ "$#" -eq 0 ] || exit 1`;
  const script = `cd ${shellQuote(source)} && find . -type f -exec sh -c ${shellQuote(batch)} sh {} +`;
  const child = Bun.spawn([adb, "shell", "-T", script], { stdout: "pipe", stderr: "pipe" });
  const [exitCode, output, error] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  if (exitCode !== 0 || error.trim()) {
    throw new Error(`Could not list source files on Android${error.trim() ? `: ${error.trim()}` : "."}`);
  }
  return parseRemoteManifest(output);
}

export async function readLocalManifest(root: string): Promise<Manifest> {
  const files = new Map<string, number>();
  const pending = [""];
  while (pending.length) {
    const relative = pending.pop()!;
    for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile()) files.set(path, (await stat(join(root, path))).size);
    }
  }
  return files;
}
