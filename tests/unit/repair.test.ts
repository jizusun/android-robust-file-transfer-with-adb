import { expect, test } from "bun:test";
import { filesNeedingRepair, groupRepairPaths, isWindowsLongPathFailure, repairBatches, safeParts } from "../../lib/repair";

test("selects missing and wrong-size files from two manifests", () => {
  const source = new Map([["same", 2], ["short", 4], ["missing", 0]]);
  const local = new Map([["same", 2], ["short", 1], ["extra", 2]]);
  expect(filesNeedingRepair(source, local)).toEqual(["short", "missing"]);
});

test("groups repair files by destination directory", () => {
  expect(groupRepairPaths(["Camera/a", "notes", "Camera/b"], false)).toEqual(
    new Map([["Camera", ["Camera/a", "Camera/b"]], [".", ["notes"]]]),
  );
  expect(groupRepairPaths(["Camera/a"], true).get("Camera")).toEqual(["Camera/a"]);
  expect(() => groupRepairPaths(["Camera/a", "Camera/A"], true)).toThrow("case conflict");
});

test("protects against unsafe relative paths and reserved Windows names", () => {
  expect(safeParts("Camera/photo.jpg", true)).toEqual(["Camera", "photo.jpg"]);
  for (const path of ["../file", "Camera//file", "Camera\\file", "/file", "Camera/NUL.txt", "Camera/trailing."]) {
    expect(() => safeParts(path, true)).toThrow("Unsafe destination path");
  }
});

test("splits long repair commands while retaining input order", () => {
  expect([...repairBatches(["a", "b", "c"], "/remote", 42)]).toEqual([["a", "b"], ["c"]]);
  expect([...repairBatches(["a", "b"], "/remote")]).toEqual([["a", "b"]]);
  expect([...repairBatches([], "/remote")]).toEqual([]);
});

test("recognizes ADB's long destination path error without treating other errors as resumable", () => {
  const prefix = 'adb: error: cannot create';
  expect(isWindowsLongPathFailure(`${prefix} '${"x".repeat(288)}': Not a directory`)).toBe(true);
  expect(isWindowsLongPathFailure(`${prefix} 'C:\\backup\\file': Not a directory`)).toBe(false);
  expect(isWindowsLongPathFailure(`${prefix} '${"x".repeat(288)}': Permission denied`)).toBe(false);
});
