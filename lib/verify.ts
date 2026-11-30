export type Manifest = ReadonlyMap<string, number>;
export type FileSnapshot = { sizes: Manifest; modificationTimes: ReadonlyMap<string, number> };
export type ScanProgress = { total: number; scanned: number; last?: string };
export type ReportScanProgress = (progress: ScanProgress) => void;

export function countFileList(paths: Uint8Array): number {
  if (paths.length && paths[paths.length - 1] !== 0) throw new Error("Incomplete Android file list.");
  let total = 0;
  for (const byte of paths) {
    if (byte === 0) total++;
  }
  return total;
}

export function compareManifests(source: Manifest, destination: Manifest, allowExtras = false): string[] {
  const differences: string[] = [];
  for (const [path, expected] of source) {
    const actual = destination.get(path);
    if (actual === undefined) differences.push(`Missing: ${JSON.stringify(path)}`);
    else if (actual !== expected) {
      differences.push(`Size mismatch: ${JSON.stringify(path)} (expected ${expected} bytes, found ${actual})`);
    }
  }
  if (!allowExtras) {
    for (const path of destination.keys()) {
      if (!source.has(path)) differences.push(`Extra: ${JSON.stringify(path)}`);
    }
  }
  return differences;
}

export function planUpdates(source: FileSnapshot, local: FileSnapshot, sizeOnly = false): Manifest {
  const changed = new Map<string, number>();
  for (const [path, size] of source.sizes) {
    if (local.sizes.get(path) !== size ||
        (!sizeOnly && source.modificationTimes.get(path) !== local.modificationTimes.get(path))) {
      changed.set(path, size);
    }
  }
  return changed;
}

/** Parses the NUL-delimited size and relative path records emitted by Android. */
export class ManifestReader {
  private files = new Map<string, number>();
  readonly modificationTimes = new Map<string, number>();
  private partial = "";
  private sizeField: string | undefined;

  push(chunk: string): Omit<ScanProgress, "total"> | undefined {
    const fields = (this.partial + chunk).split("\0");
    this.partial = fields.pop()!;
    let last: string | undefined;
    for (const field of fields) {
      if (this.sizeField === undefined) {
        this.sizeField = field;
        continue;
      }
      const metadata = /^(\d+)(?::(-?\d+))?$/.exec(this.sizeField);
      const size = Number(metadata?.[1]);
      const mtime = metadata?.[2] === undefined ? undefined : Number(metadata[2]);
      const path = field.slice(2);
      if (!Number.isSafeInteger(size) || (mtime !== undefined && !Number.isSafeInteger(mtime)) ||
          !field.startsWith("./") || !path || this.files.has(path)) {
        throw new Error("Invalid entry in Android file list.");
      }
      this.files.set(path, size);
      if (mtime !== undefined) this.modificationTimes.set(path, mtime);
      this.sizeField = undefined;
      last = path;
    }
    return last === undefined ? undefined : { scanned: this.files.size, last };
  }

  finish(): Manifest {
    if (this.partial || this.sizeField !== undefined) throw new Error("Incomplete Android file list.");
    return this.files;
  }
}
