import { lstat, mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { join, posix } from "node:path";
import type { Manifest } from "./verify";

export function filesNeedingRepair(source: Manifest, destination: Manifest): string[] {
  return [...source.keys()].filter((path) => source.get(path) !== destination.get(path));
}

function safeParts(path: string, windowsPaths: boolean): string[] {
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

async function entryAt(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function assertExactName(entries: string[], name: string, path: string) {
  if (entries.some((entry) => entry !== name && entry.toLowerCase() === name.toLowerCase())) {
    throw new Error(`Unsafe destination path (case conflict): ${JSON.stringify(path)}`);
  }
}

async function ensureParent(root: string, parts: string[], windowsPaths: boolean): Promise<string> {
  let parent = root;
  for (const part of parts) {
    const path = join(parent, part);
    const entries = windowsPaths ? await readdir(parent) : [];
    assertExactName(entries, part, path);
    const entry = await entryAt(path);
    if (!entry) await mkdir(path);
    else if (!entry.isDirectory() || (windowsPaths && !entries.includes(part))) {
      throw new Error(`Unsafe destination directory: ${path}`);
    }
    parent = path;
  }
  return parent;
}

export async function pullRepairBatch(adb: string, paths: string[], destination: string): Promise<void> {
  const child = Bun.spawn([adb, "pull", "-a", ...paths, destination], { stdout: "ignore", stderr: "pipe" });
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(`ADB repair pull failed with exit code ${code}: ${stderr.trim()}`);
}

export async function repairFiles(
  adb: string,
  sourceRoot: string,
  root: string,
  source: Manifest,
  paths: string[],
  pull: typeof pullRepairBatch,
  report: (message: string) => void,
  windowsPaths = process.platform === "win32",
): Promise<void> {
  if (!sourceRoot.startsWith("/")) throw new Error("Repair requires an absolute Android source path.");
  if (!(await lstat(root)).isDirectory()) throw new Error(`Unsafe destination directory: ${root}`);
  const groups = new Map<string, string[]>();
  const windowsNames = new Set<string>();
  for (const path of paths) {
    safeParts(path, windowsPaths);
    const normalized = path.toLowerCase();
    if (windowsPaths && windowsNames.has(normalized)) throw new Error(`Unsafe destination path (case conflict): ${path}`);
    windowsNames.add(normalized);
    const directory = posix.dirname(path);
    const group = groups.get(directory);
    if (group) group.push(path);
    else groups.set(directory, [path]);
  }

  let copied = 0;
  const remotePrefix = sourceRoot.replace(/\/+$/, "");
  for (const [directory, group] of groups) {
    const parent = await ensureParent(root, directory === "." ? [] : safeParts(directory, windowsPaths), windowsPaths);
    const entries = new Map<string, string>();
    if (windowsPaths) {
      for (const name of await readdir(parent)) entries.set(name.toLowerCase(), name);
    }
    for (const path of group) {
      const name = posix.basename(path);
      const existingName = entries.get(name.toLowerCase());
      if (existingName !== undefined && existingName !== name) {
        throw new Error(`Unsafe destination path (case conflict): ${path}`);
      }
      const target = await entryAt(join(parent, name));
      if (target && (!target.isFile() || (windowsPaths && existingName !== name))) {
        throw new Error(`Unsafe destination file: ${path}`);
      }
    }
    let offset = 0;
    while (offset < group.length) {
      // Leave room for the executable and staging path in Windows' command line.
      const batch: string[] = [];
      let argumentLength = 0;
      while (offset < group.length) {
        const remote = `${remotePrefix}/${group[offset]}`;
        if (batch.length && argumentLength + 2 * remote.length + 3 > 7000) break;
        batch.push(group[offset++]);
        argumentLength += 2 * remote.length + 3;
      }
      const stage = await mkdtemp(join(parent, ".adb-bulk-repair-"));
      try {
        await pull(adb, batch.map((path) => `${remotePrefix}/${path}`), stage);
        for (const path of batch) {
          const staged = await entryAt(join(stage, posix.basename(path)));
          if (!staged?.isFile() || staged.size !== source.get(path)) {
            throw new Error(`Unexpected size for staged file ${JSON.stringify(path)}.`);
          }
        }
        for (const path of batch) {
          const name = posix.basename(path);
          await rename(join(stage, name), join(parent, name));
        }
        copied += batch.length;
        report(`Repaired ${copied}/${paths.length} files.`);
      } finally {
        await rm(stage, { recursive: true, force: true });
      }
    }
  }
}
