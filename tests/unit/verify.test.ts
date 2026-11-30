import { expect, test } from "bun:test";
import { compareManifests, ManifestReader } from "../../lib/verify";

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
