import { expect, test } from "bun:test";
import { calculateProgress, formatForcedSpeed, formatProgress, formatScanSize, parseAdbProgress, parseTotalBytes } from "../../lib/progress";
import { bulkLayout, formatFileList, formatRsyncProgress, formatRsyncSummary } from "../../lib/rsync-output";
import { join } from "node:path";

const MiB = 1024 ** 2;

test("shows scan totals in decimal megabytes to two places", () => {
  expect(formatScanSize(6_072_562_810)).toBe("6072.56 MB");
  expect(formatScanSize(8_212)).toBe("0.01 MB");
});

test("formats a live write rate with ADB's overall percent when available", () => {
  expect(parseAdbProgress("[ 76%] /sdcard/Download/a.mp3: 14%")).toBe(76);
  expect(parseAdbProgress("[100%] file")).toBe(100);
  expect(parseAdbProgress("[101%] invalid")).toBeNull();
  expect(parseAdbProgress("2 files pulled, 0 skipped")).toBeNull();
  expect(formatForcedSpeed(50 * MiB, 10 * MiB, 2, 76)).toBe("76% | 20.00 MiB/s (approx.)");
  expect(formatForcedSpeed(50 * MiB, 10 * MiB, 2, null)).toBe("20.00 MiB/s (approx.)");
});

test("uses the source trailing slash to select the destination layout", () => {
  expect(bulkLayout("/sdcard/Download/", "backup", true)).toEqual({ remote: "/sdcard/Download/.", target: "backup", prefix: "" });
  expect(bulkLayout("/sdcard/Download", "backup", false)).toEqual({
    remote: "/sdcard/Download", target: join("backup", "Download"), prefix: "Download/",
  });
});

test("formats stable rsync-style paths, whole-copy progress, and byte totals", () => {
  expect(formatFileList(new Map([["z.txt", 1], ["nested/a.txt", 1]]), "Download/"))
    .toEqual(["Download/nested/a.txt", "Download/z.txt"]);
  expect(formatRsyncProgress({ bytes: 1200, percent: 50, megabytesPerSecond: 2, files: 1, elapsedSeconds: 65 }))
    .toBe("1,200  50%  2.00 MiB/s  0:01:05");
  expect(formatRsyncProgress({ bytes: 0, percent: null, megabytesPerSecond: 0, files: 0, elapsedSeconds: 0 })).toContain(" --%");
  expect(formatRsyncSummary(1200, 2, true, true)).toEqual([
    "Number of regular files to transfer: 2", "Total file size: 1,200 bytes", "total size is 1,200 (DRY RUN)",
  ]);
  expect(formatRsyncSummary(1200, 2, false, false)).toEqual(["total size is 1,200"]);
  expect(formatRsyncSummary(1200, 2, true, false)[0]).toBe("Number of regular files transferred: 2");
});

test("converts Android du output from KiB to bytes", () => {
  expect(parseTotalBytes("4096\t/sdcard/DCIM\r\n")).toBe(4 * MiB);
  expect(parseTotalBytes("not available")).toBeNull();
});

test("calculates percent and speed for the measured interval", () => {
  expect(calculateProgress(30 * MiB, 100 * MiB, 10 * MiB, 5)).toEqual({
    bytes: 30 * MiB,
    percent: 30,
    megabytesPerSecond: 4,
  });
});

test("caps progress and handles missing totals and zero elapsed time", () => {
  expect(calculateProgress(20 * MiB, 10 * MiB, 0, 1).percent).toBe(100);
  expect(calculateProgress(MiB, null, 0, 0)).toEqual({
    bytes: MiB,
    percent: null,
    megabytesPerSecond: 0,
  });
});

test("formats statistics with or without a total", () => {
  const sample = { bytes: 1024 ** 3, megabytesPerSecond: 4, files: 40, elapsedSeconds: 65 };
  expect(formatProgress({ ...sample, percent: 25 })).toBe("25.0% | 1.00 GB copied | 4.00 MB/s | 40 files | 00:01:05");
  expect(formatProgress({ ...sample, percent: null })).toStartWith("1.00 GB copied");
});
