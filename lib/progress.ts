export type Progress = {
  bytes: number;
  percent: number | null;
  megabytesPerSecond: number;
  files: number;
  elapsedSeconds: number;
};

export function parseTotalBytes(output: string): number | null {
  const match = output.trim().match(/^(\d+)/);
  if (!match) return null;
  const kilobytes = Number(match[1]);
  return Number.isSafeInteger(kilobytes) ? kilobytes * 1024 : null;
}

export function calculateProgress(
  bytes: number,
  totalBytes: number | null,
  previousBytes: number,
  elapsedSeconds: number,
): Pick<Progress, "bytes" | "percent" | "megabytesPerSecond"> {
  return {
    bytes,
    percent: totalBytes && totalBytes > 0 ? Math.min(100, (bytes / totalBytes) * 100) : null,
    megabytesPerSecond: elapsedSeconds > 0
      ? Math.max(0, (bytes - previousBytes) / elapsedSeconds / (1024 * 1024))
      : 0,
  };
}

export function parseAdbProgress(line: string): number | null {
  const match = /^\[\s*(\d{1,3})%\]/.exec(line);
  const percent = Number(match?.[1]);
  return percent >= 0 && percent <= 100 ? percent : null;
}

export function formatForcedSpeed(bytes: number, previousBytes: number, seconds: number, percent: number | null): string {
  const { megabytesPerSecond } = calculateProgress(bytes, null, previousBytes, seconds);
  const progress = percent === null ? "" : `${percent}% | `;
  return `${progress}${megabytesPerSecond.toFixed(2)} MiB/s (approx.)`;
}

export function formatScanSize(bytes: number): string {
  return `${(bytes / 1_000_000).toFixed(2)} MB`;
}

export function formatProgress(progress: Progress): string {
  const gb = (progress.bytes / (1024 ** 3)).toFixed(2);
  const percent = progress.percent === null ? "" : `${progress.percent.toFixed(1)}% | `;
  const seconds = Math.max(0, Math.floor(progress.elapsedSeconds));
  const elapsed = `${String(Math.floor(seconds / 3600)).padStart(2, "0")}:${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
  return `${percent}${gb} GB copied | ${progress.megabytesPerSecond.toFixed(2)} MB/s | ${progress.files.toLocaleString()} files | ${elapsed}`;
}
