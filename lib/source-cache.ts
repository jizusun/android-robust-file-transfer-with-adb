import { isAbsolute, join, relative, sep } from "node:path";
import type { Manifest } from "./verify";

export type SourceIdentity = { serial: string; source: string };
type Cache = SourceIdentity & { format: "adb-bulk-source-v1"; files: [string, number][] };

export function cacheDirectoryFor(platform: string, env: Record<string, string | undefined>, home: string): string {
  if (platform === "win32") {
    return join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "adb-bulk", "cache");
  }
  const fallback = platform === "darwin" ? join(home, "Library", "Caches") : join(home, ".cache");
  return join(env.XDG_CACHE_HOME || fallback, "adb-bulk");
}

export function normalizeCachedSource(source: string): string {
  return source.replace(/\/+$/, "") || "/";
}

export function defaultSourceCachePath(directory: string, destination: string, source: string): string {
  const key = Bun.CryptoHasher.hash("sha256", JSON.stringify([destination, normalizeCachedSource(source)]), "hex");
  return join(directory, `${key}.json`);
}

export function isInside(folder: string, path: string): boolean {
  const suffix = relative(folder, path);
  return !isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`);
}

export function decodeSourceCache(value: unknown, path: string): Cache {
  const cache = value as Partial<Cache> | null;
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

export function encodeSourceCache(identity: SourceIdentity, manifest: Manifest): string {
  const cache: Cache = { format: "adb-bulk-source-v1", ...identity, files: [...manifest] };
  return JSON.stringify(cache);
}
