import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertEmptyDestination } from "../../src/copy";
import { repairFiles } from "../../src/repair";
import { assertCacheOutsideBackup } from "../../src/source-cache";
import { readLocalFileSizes, readLocalManifest } from "../../src/verify";

async function withTemp(run: (directory: string) => Promise<void>) {
  const temporary = await mkdtemp(join(tmpdir(), "adb-bulk-integration-"));
  try {
    await run(temporary);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

test("creates a new destination and protects existing files", () => withTemp(async (root) => {
  const target = join(root, "backup");
  await assertEmptyDestination(target);
  expect(await readdir(target)).toEqual([]);
  await writeFile(join(target, "existing"), "keep");
  await expect(assertEmptyDestination(target)).rejects.toThrow("Destination must be empty");
  expect(await readFile(join(target, "existing"), "utf8")).toBe("keep");
}));

test("reads actual nested files and can recheck a subset by path", () => withTemp(async (root) => {
  await mkdir(join(root, "Camera"));
  await writeFile(join(root, "Camera", "one"), "abc");
  await writeFile(join(root, "empty"), "");
  await symlink(join(root, "Camera"), join(root, "alias"), "junction");
  const counts: number[] = [];
  expect(await readLocalManifest(root, (progress) => counts.push(progress.scanned)))
    .toEqual(new Map([["Camera/one", 3], ["empty", 0]]));
  expect(counts).toEqual([0, 1, 2]);
  expect(await readLocalFileSizes(root, ["Camera/one"])).toEqual(new Map([["Camera/one", 3]]));
}));

test("rejects direct and linked cache paths that point into the backup", () => withTemp(async (root) => {
  const backup = join(root, "backup");
  const alias = join(root, "alias");
  await mkdir(backup);
  await symlink(backup, alias, "junction");
  await expect(assertCacheOutsideBackup(join(backup, "nested", "source.json"), backup)).rejects.toThrow("outside the backup");
  await expect(assertCacheOutsideBackup(join(alias, "nested", "source.json"), backup)).rejects.toThrow("outside the backup");
  await expect(assertCacheOutsideBackup(join(root, "cache", "source.json"), backup)).resolves.toBeUndefined();
  expect(await readdir(backup)).toEqual([]);
}));

test("repair rejects a linked destination before writing to its target", () => withTemp(async (root) => {
  const backup = join(root, "backup");
  const outside = join(root, "outside");
  await mkdir(backup);
  await mkdir(outside);
  await symlink(outside, join(backup, "Camera"), "junction");
  const file = "Camera/photo.jpg";
  await expect(repairFiles("adb", "/remote", backup, new Map([[file, 1]]), [file], () => {}))
    .rejects.toThrow("Unsafe destination directory");
  expect(await readdir(outside)).toEqual([]);
}));
