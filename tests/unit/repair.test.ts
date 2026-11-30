import { expect, mock, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repairFiles } from "../../lib/repair";

async function withRepair(run: (root: string, repair: (file: string) => Promise<void>) => Promise<void>) {
  const root = await fs.mkdtemp(join(tmpdir(), "adb-bulk-repair-test-"));
  const pull = mock(async () => { throw new Error("Unexpected pull"); });
  try {
    await run(root, (file) => repairFiles("adb", "/remote", root, new Map([[file, 3]]), [file], pull, () => {}, true));
    expect(pull).not.toHaveBeenCalled();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test("rejects escaping and reserved Windows paths before pulling", () => withRepair(async (_root, repair) => {
  await expect(repair("../somewhere")).rejects.toThrow("Unsafe destination path");
  await expect(repair("Camera/NUL.txt")).rejects.toThrow("Unsafe destination path");
}));

test("rejects a case conflict in a Windows folder or filename", () => withRepair(async (root, repair) => {
  await fs.mkdir(join(root, "Camera"));
  await fs.writeFile(join(root, "Camera", "Photo.jpg"), "old");
  await expect(repair("camera/new.jpg")).rejects.toThrow("case conflict");
  await expect(repair("Camera/photo.jpg")).rejects.toThrow("case conflict");
  expect(await fs.readFile(join(root, "Camera", "Photo.jpg"), "utf8")).toBe("old");
}));

test("rejects replacing an existing folder with a file", () => withRepair(async (root, repair) => {
  await fs.mkdir(join(root, "folder"));
  await expect(repair("folder")).rejects.toThrow("Unsafe destination file");
}));

test("propagates inaccessible destination metadata instead of treating it as missing", () => withRepair(async (root, repair) => {
  const original = fs.lstat;
  const failure = Object.assign(new Error("Access denied"), { code: "EACCES" });
  const stat = spyOn(fs, "lstat").mockImplementation((path, options) =>
    path === join(root, "locked") ? Promise.reject(failure) : original(path, options));
  try {
    await expect(repair("locked")).rejects.toThrow("Access denied");
  } finally {
    stat.mockRestore();
  }
}));
