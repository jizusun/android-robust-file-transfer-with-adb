import { copyFile, lstat, mkdir, mkdtemp, readdir, rename, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import type { Manifest } from "../lib/verify";
import { groupRepairPaths, repairBatches, safeParts } from "../lib/repair";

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

async function pullRepairBatch(adb: string, paths: string[], destination: string): Promise<void> {
  const child = Bun.spawn([adb, "pull", "-a", ...paths, destination], { stdout: "ignore", stderr: "pipe" });
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(`ADB repair pull failed with exit code ${code}: ${stderr.trim()}`);
}

async function checkedStage(path: string, relative: string, expected: number | undefined, mtime: number | undefined) {
  const staged = await entryAt(path);
  if (!staged?.isFile() || staged.size !== expected) {
    throw new Error(`Unexpected size for staged file ${JSON.stringify(relative)}.`);
  }
  if (mtime !== undefined && Math.floor(staged.mtimeMs / 1000) !== mtime) {
    throw new Error(`Unexpected modification time for staged file ${JSON.stringify(relative)}.`);
  }
  return staged;
}

async function pullLongName(
  adb: string, remote: string, parent: string, relative: string,
  expected: number | undefined, mtime: number | undefined,
): Promise<void> {
  const shortFolder = await mkdtemp(join(tmpdir(), "ab-"));
  try {
    const shortFile = join(shortFolder, "file");
    await pullRepairBatch(adb, [remote], shortFile);
    const file = await checkedStage(shortFile, relative, expected, mtime);
    const localFolder = await mkdtemp(join(parent, ".adb-bulk-repair-"));
    try {
      const localFile = join(localFolder, "file");
      await copyFile(shortFile, localFile);
      await utimes(localFile, file.atime, file.mtime);
      await rename(localFile, join(parent, posix.basename(relative)));
    } finally {
      await rm(localFolder, { recursive: true, force: true });
    }
  } finally {
    await rm(shortFolder, { recursive: true, force: true });
  }
}

export async function repairFiles(
  adb: string,
  sourceRoot: string,
  root: string,
  source: Manifest,
  paths: string[],
  report: (message: string) => void,
  modificationTimes?: ReadonlyMap<string, number>,
): Promise<void> {
  if (!sourceRoot.startsWith("/")) throw new Error("Repair requires an absolute Android source path.");
  if (!(await lstat(root)).isDirectory()) throw new Error(`Unsafe destination directory: ${root}`);
  const windowsPaths = process.platform === "win32";
  const groups = groupRepairPaths(paths, windowsPaths);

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
    const shortPaths: string[] = [];
    for (const path of group) {
      if (!windowsPaths || join(parent, ".adb-bulk-repair-123456", posix.basename(path)).length < 260) {
        shortPaths.push(path);
        continue;
      }
      report(`Using a short temporary name for ${JSON.stringify(path)}.`);
      await pullLongName(adb, `${remotePrefix}/${path}`, parent, path, source.get(path), modificationTimes?.get(path));
      report(`Repaired ${++copied}/${paths.length} files.`);
    }
    for (const batch of repairBatches(shortPaths, remotePrefix)) {
      const stage = await mkdtemp(join(parent, ".adb-bulk-repair-"));
      try {
        await pullRepairBatch(adb, batch.map((path) => `${remotePrefix}/${path}`), stage);
        for (const path of batch) {
          await checkedStage(join(stage, posix.basename(path)), path, source.get(path), modificationTimes?.get(path));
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
