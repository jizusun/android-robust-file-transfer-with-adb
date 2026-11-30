import { lstat, mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { cacheDirectoryFor, decodeSourceCache, encodeSourceCache, isInside, normalizeCachedSource } from "../lib/source-cache";
import type { SourceIdentity } from "../lib/source-cache";
import type { Manifest } from "../lib/verify";

export function sourceCacheDirectory(): string {
  return cacheDirectoryFor(process.platform, Bun.env, homedir());
}

async function resolveParent(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    const parent = dirname(path);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === path) throw error;
    return join(await resolveParent(parent), basename(path));
  }
}

export async function assertCacheOutsideBackup(path: string, destination: string): Promise<void> {
  if (!isInside(destination, path)) {
    const backup = await realpath(destination);
    const cache = join(await resolveParent(dirname(path)), basename(path));
    if (!isInside(backup, cache)) return;
  }
  throw new Error("The source cache must be outside the backup folder.");
}

async function readCache(path: string): Promise<ReturnType<typeof decodeSourceCache> | undefined> {
  try {
    if (!(await lstat(path)).isFile()) throw new Error(`Source cache is not a regular file: ${path}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  return decodeSourceCache(await Bun.file(path).json(), path);
}

export async function cachedSourceManifest(
  path: string,
  identity: SourceIdentity,
  refresh: boolean,
  scan: () => Promise<Manifest>,
  report: (message: string) => void,
): Promise<Manifest> {
  const existing = await readCache(path);
  if (existing && (existing.serial !== identity.serial ||
      normalizeCachedSource(existing.source) !== normalizeCachedSource(identity.source))) {
    throw new Error("The source cache belongs to a different Android device or source. Choose a different cache file.");
  }
  if (existing && !refresh) {
    report(`Using cached Android source list: ${existing.files.length} files from ${JSON.stringify(path)}.`);
    return new Map(existing.files);
  }

  const manifest = await scan();
  await mkdir(dirname(path), { recursive: true });
  const temporaryFolder = await mkdtemp(join(dirname(path), ".adb-bulk-cache-"));
  try {
    const temporaryFile = join(temporaryFolder, "source.json");
    await Bun.write(temporaryFile, encodeSourceCache(identity, manifest));
    await rename(temporaryFile, path);
  } finally {
    await rm(temporaryFolder, { recursive: true, force: true });
  }
  report(`Saved Android source list to ${JSON.stringify(path)}.`);
  return manifest;
}
