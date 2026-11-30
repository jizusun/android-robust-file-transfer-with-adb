import { expect, test } from "bun:test";
import { compareManifests, countFileList, ManifestReader, planUpdates } from "../../lib/verify";

function parseRemoteManifest(input: string) {
  const reader = new ManifestReader();
  reader.push(input);
  return reader.finish();
}

test("reads sized files with spaces, apostrophes, or newlines", () => {
  const records = ["0", "./empty", "12", "./nested/a b's\nphoto.jpg", ""].join("\0");
  expect(parseRemoteManifest(records)).toEqual(new Map([["empty", 0], ["nested/a b's\nphoto.jpg", 12]]));
  expect(parseRemoteManifest("")).toEqual(new Map());
});

test("rejects incomplete and invalid records", () => {
  expect(() => parseRemoteManifest(["4", "./file"].join("\0"))).toThrow("Incomplete");
  expect(() => parseRemoteManifest(["-4", "./file", ""].join("\0"))).toThrow("Invalid");
});

test("reports missing, extra, and size-mismatched files", () => {
  const source = new Map([["empty", 0], ["missing", 1], ["changed", 2]]);
  const destination = new Map([["empty", 0], ["changed", 3], ["extra", 4]]);
  expect(compareManifests(source, destination)).toEqual([
    'Missing: "missing"',
    'Size mismatch: "changed" (expected 2 bytes, found 3)',
    'Extra: "extra"',
  ]);
});

test("parses split file records from plain text chunks", () => {
  const reader = new ManifestReader();
  expect(reader.push("12\0./Camera/")).toBeUndefined();
  expect(reader.push("photo.jpg\0")).toEqual({ scanned: 1, last: "Camera/photo.jpg" });
  expect(reader.push("0\0./empty\0")).toEqual({ scanned: 2, last: "empty" });
  expect(reader.finish()).toEqual(new Map([["Camera/photo.jpg", 12], ["empty", 0]]));
});

test("parses file modification times in the Android scan", () => {
  const reader = new ManifestReader();
  reader.push(["3:1700000000", "./Camera/photo.jpg", "0:-1", "./empty", ""].join("\0"));
  expect(reader.finish()).toEqual(new Map([["Camera/photo.jpg", 3], ["empty", 0]]));
  expect(reader.modificationTimes).toEqual(new Map([["Camera/photo.jpg", 1700000000], ["empty", -1]]));
  expect(() => new ManifestReader().push(["3:invalid", "./file", ""].join("\0"))).toThrow("Invalid entry");
});

test("uses size and modification time for updates, and ignores local extras", () => {
  const source = { sizes: new Map([["same", 3], ["edited", 3], ["new", 2]]), modificationTimes: new Map([["same", 10], ["edited", 20], ["new", 20]]) };
  const local = { sizes: new Map([["same", 3], ["edited", 3], ["extra", 2]]), modificationTimes: new Map([["same", 10], ["edited", 10], ["extra", 20]]) };
  expect([...planUpdates(source, local)]).toEqual([["edited", 3], ["new", 2]]);
  expect([...planUpdates(source, local, true)]).toEqual([["new", 2]]);
  expect(compareManifests(source.sizes, local.sizes, true)).toEqual(['Missing: "new"']);
});

test("counts NUL-delimited paths without confusing newlines for extra files", () => {
  const bytes = new TextEncoder();
  expect(countFileList(bytes.encode("./a\nname\0./Camera/b\0"))).toBe(2);
  expect(countFileList(new Uint8Array())).toBe(0);
  expect(() => countFileList(bytes.encode("./incomplete"))).toThrow("Incomplete Android file list");
});
