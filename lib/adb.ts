import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseTotalBytes } from "./progress";

export type TransferResult = { exitCode: number; stdout: string; stderr: string };
export type TransferHandle = { done: Promise<TransferResult>; stop: () => void };

export function resolveAdb(
  explicitPath?: string,
  environmentPath = Bun.env.ADB_PATH,
  which: (name: string) => string | undefined = (name) => Bun.which(name) ?? undefined,
): string {
  const requested = explicitPath ?? environmentPath;
  if (requested) {
    if (existsSync(requested)) return resolve(requested);
    const found = which(requested);
    if (found) return found;
    throw new Error(`ADB executable not found: ${requested}`);
  }
  const found = which("adb.exe") ?? which("adb");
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
