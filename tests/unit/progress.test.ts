import { expect, test } from "bun:test";
import { calculateProgress, formatProgress, parseTotalBytes } from "../../lib/progress";

const MiB = 1024 ** 2;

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
