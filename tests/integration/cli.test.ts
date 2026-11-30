import { expect, test } from "bun:test";

const cli = new URL("../../src/cli.ts", import.meta.url);

function launch(...args: string[]) {
  return Bun.spawnSync([process.execPath, Bun.fileURLToPath(cli), ...args], { stdout: "pipe", stderr: "pipe" });
}

test("the real launcher prints help without requiring ADB", () => {
  const result = launch("--help");
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain("Usage: adb-bulk");
});

test("the real launcher returns a useful error for missing arguments", () => {
  const result = launch();
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("--source is required");
});
