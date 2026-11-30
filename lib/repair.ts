import { posix } from "node:path";
import type { Manifest } from "./verify";

export function filesNeedingRepair(source: Manifest, destination: Manifest): string[] {
  return [...source.keys()].filter((path) => source.get(path) !== destination.get(path));
}

export function isWindowsLongPathFailure(output: string): boolean {
  for (const line of output.split(/[\r\n]+/)) {
    const match = /^adb: error: (?:cannot create|failed to create directory) '(.*)': (?:Not a directory|File name too long)$/i.exec(line);
    if (match && match[1].length >= 260) return true;
  }
  return false;
}

export function safeParts(path: string, windowsPaths: boolean): string[] {
  const parts = path.split("/");
  for (const part of parts) {
    const invalidWindowsName = windowsPaths && (
      /[<>:"|?*\x00-\x1f]|[. ]$/.test(part) ||
      /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)
    );
    if (!part || part === "." || part === ".." || part.includes("\\") || invalidWindowsName) {
      throw new Error(`Unsafe destination path: ${JSON.stringify(path)}`);
    }
  }
  return parts;
}

export function groupRepairPaths(paths: string[], windowsPaths: boolean): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  const windowsNames = new Set<string>();
  for (const path of paths) {
    safeParts(path, windowsPaths);
    if (windowsPaths) {
      const normalized = path.toLowerCase();
      if (windowsNames.has(normalized)) throw new Error(`Unsafe destination path (case conflict): ${path}`);
      windowsNames.add(normalized);
    }
    const directory = posix.dirname(path);
    const group = groups.get(directory);
    if (group) group.push(path);
    else groups.set(directory, [path]);
  }
  return groups;
}

export function* repairBatches(paths: string[], remotePrefix: string, limit = 7000): Generator<string[]> {
  let batch: string[] = [];
  let argumentLength = 0;
  for (const path of paths) {
    const remote = `${remotePrefix}/${path}`;
    const length = 2 * remote.length + 3;
    // Leave room for the executable and staging path in Windows' command line.
    if (batch.length && argumentLength + length > limit) {
      yield batch;
      batch = [];
      argumentLength = 0;
    }
    batch.push(path);
    argumentLength += length;
  }
  if (batch.length) yield batch;
}
