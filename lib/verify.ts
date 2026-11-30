export type Manifest = ReadonlyMap<string, number>;
export type ScanProgress = { total?: number; scanned: number; last?: string };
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

/** Parses the NUL-delimited size and relative path records emitted by Android. */
export class ManifestReader {
  private files = new Map<string, number>();
  private partial = "";
  private sizeField: string | undefined;

  push(chunk: string): ScanProgress | undefined {
    const fields = (this.partial + chunk).split("\0");
    this.partial = fields.pop()!;
    let last: string | undefined;
    for (const field of fields) {
      if (this.sizeField === undefined) {
        this.sizeField = field;
        continue;
      }
      const size = Number(this.sizeField);
      const path = field.slice(2);
      if (!/^\d+$/.test(this.sizeField) || !Number.isSafeInteger(size) ||
          !field.startsWith("./") || !path || this.files.has(path)) {
        throw new Error("Invalid entry in Android file list.");
      }
      this.files.set(path, size);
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
