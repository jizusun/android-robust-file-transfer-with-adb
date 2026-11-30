import { existsSync } from "node:fs";
import { mkdtemp, rmdir, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix, resolve, win32 } from "node:path";
import { parseTotalBytes } from "../lib/progress";
import { safeParts } from "../lib/repair";

export type TransferResult = { exitCode: number; stdout: string; stderr: string };
export type TransferHandle = { done: Promise<TransferResult>; stop: () => void };

export function resolveAdb(explicitPath?: string): string {
  const requested = explicitPath ?? Bun.env.ADB_PATH;
  if (requested) {
    if (existsSync(requested)) return resolve(requested);
    const found = Bun.which(requested);
    if (found) return found;
    throw new Error(`ADB executable not found: ${requested}`);
  }
  const found = Bun.which("adb.exe") ?? Bun.which("adb");
  if (!found) throw new Error("ADB not found. Add Platform Tools to PATH or use --adb / ADB_PATH.");
  return found;
}

export function startAdbPull(adb: string, source: string, destination: string): TransferHandle {
  const child = Bun.spawn({ cmd: [adb, "pull", "-a", source, destination], stdout: "pipe", stderr: "pipe" });
  const stdout = new Response(child.stdout).text();
  const stderr = new Response(child.stderr).text();
  const done = child.exited.then(async (exitCode) => ({ exitCode, stdout: await stdout, stderr: await stderr }));
  return { done, stop: () => child.kill() };
}

function nativePull(adb: string, source: string, destination: string): Promise<number> {
  return Bun.spawn([adb, "pull", "-a", source, destination], {
    stdin: "ignore", stdout: "inherit", stderr: "inherit",
  }).exited;
}

export async function runNativeAdbPull(adb: string, source: string, destination: string, intervalSeconds: number): Promise<number> {
  if (process.platform !== "win32") return nativePull(adb, source, destination);
  const progress = await import("./forced-progress").catch(() => undefined);
  const pull = (remote: string, local: string) => progress
    ? progress.pullWithWindowsSpeed([adb, "pull", "-a", remote, local], intervalSeconds)
    : nativePull(adb, remote, local);
  if (!source.endsWith("/.")) return pull(source, win32.toNamespacedPath(destination));

  // ADB appends a literal dot for a contents-only pull, which Win32 extended paths reject.
  // A directory junction lets ADB use the Android folder's name while writing to the exact target.
  const namedSource = source.slice(0, -2);
  const name = posix.basename(namedSource);
  try {
    safeParts(name, true);
  } catch {
    return pull(source, destination);
  }
  const aliasRoot = await mkdtemp(join(tmpdir(), "adb-bulk-"));
  try {
    const alias = join(aliasRoot, name);
    try {
      await symlink(destination, alias, "junction");
    } catch {
      return await pull(source, destination);
    }
    try {
      return await pull(namedSource, win32.toNamespacedPath(aliasRoot));
    } finally {
      await unlink(alias);
    }
  } finally {
    await rmdir(aliasRoot);
  }
}

export function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

async function readAdbOutput(adb: string, ...args: string[]) {
  const child = Bun.spawn([adb, ...args], { stdout: "pipe", stderr: "ignore" });
  const [exitCode, output] = await Promise.all([child.exited, Bun.readableStreamToText(child.stdout)]);
  return { exitCode, output: output.trim() };
}

export async function isDeviceReady(adb: string): Promise<boolean> {
  const { exitCode, output } = await readAdbOutput(adb, "get-state");
  return exitCode === 0 && output === "device";
}

export async function getDeviceSerial(adb: string): Promise<string> {
  const { exitCode, output } = await readAdbOutput(adb, "get-serialno");
  if (exitCode !== 0 || !output || output === "unknown") throw new Error("Could not identify the selected ADB device.");
  return output;
}

export async function getTotalBytes(adb: string, source: string): Promise<number | null> {
  const { exitCode, output } = await readAdbOutput(adb, "shell", `du -sk ${shellQuote(source)}`);
  return exitCode === 0 ? parseTotalBytes(output) : null;
}
