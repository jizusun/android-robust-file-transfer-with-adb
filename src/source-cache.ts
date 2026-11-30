import { lstat, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Manifest } from "./verify";

type SourceIdentity = { serial: string; source: string };
type Cache = SourceIdentity & { format: "adb-bulk-source-v1"; files: [string, number][] };

async function readCache(path: string): Promise<Cache | undefined> {
  try {
    if (!(await lstat(path)).isFile()) throw new Error(`Source cache is not a regular file: ${path}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const cache: Partial<Cache> | null = JSON.parse(await readFile(path, "utf8"));
  if (!cache || cache.format !== "adb-bulk-source-v1" ||
      typeof cache.serial !== "string" || typeof cache.source !== "string" ||
      !Array.isArray(cache.files) ||
      !cache.files.every((entry) => Array.isArray(entry) && entry.length === 2 &&
        typeof entry[0] === "string" && entry[0] !== "" &&
        Number.isSafeInteger(entry[1]) && entry[1] >= 0) ||
      new Set(cache.files.map(([file]) => file)).size !== cache.files.length) {
    throw new Error(`Invalid adb-bulk source cache: ${path}`);
  }
  return cache as Cache;
}

export async function cachedSourceManifest(
  path: string,
  identity: SourceIdentity,
  refresh: boolean,
  scan: () => Promise<Manifest>,
  report: (message: string) => void,
): Promise<Manifest> {
  const existing = await readCache(path);
  if (existing && (existing.serial !== identity.serial || existing.source !== identity.source)) {
    throw new Error("The source cache belongs to a different Android device or source. Choose a different cache file.");
  }
  if (existing && !refresh) {
    report(`Using cached Android source list: ${existing.files.length} files from ${JSON.stringify(path)}.`);
    return new Map(existing.files);
  }

  const manifest = await scan();
  const cache: Cache = { format: "adb-bulk-source-v1", ...identity, files: [...manifest] };
  const temporaryFolder = await mkdtemp(join(dirname(path), ".adb-bulk-cache-"));
  try {
    const temporaryFile = join(temporaryFolder, "source.json");
    await writeFile(temporaryFile, JSON.stringify(cache));
    await rename(temporaryFile, path);
  } finally {
    await rm(temporaryFolder, { recursive: true, force: true });
  }
  report(`Saved Android source list to ${JSON.stringify(path)}.`);
  return manifest;
}
