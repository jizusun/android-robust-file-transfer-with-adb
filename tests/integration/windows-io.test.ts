import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test.skipIf(process.platform !== "win32")("reads write bytes from a real running Windows process", async () => {
  const { openWindowsWriteCounter } = await import("../../src/windows-io");
  const root = await mkdtemp(join(tmpdir(), "adb-bulk-io-test-"));
  const script = `
    const input = Bun.stdin.stream().getReader();
    await input.read();
    await Bun.write(Bun.argv.at(-1), new Uint8Array(4 * 1024 ** 2));
    console.log("written");
    await input.read();
  `;
  const child = Bun.spawn([process.execPath, "-e", script, "--", join(root, "data.bin")], {
    stdin: "pipe", stdout: "pipe", stderr: "inherit",
  });
  const counter = openWindowsWriteCounter(child.pid);
  try {
    expect(counter).not.toBeNull();
    const before = counter!.read()!;
    child.stdin.write("write");
    child.stdin.flush();
    const ready = await child.stdout.getReader().read();
    expect(new TextDecoder().decode(ready.value)).toContain("written");
    expect(counter!.read()! - before).toBeGreaterThanOrEqual(4 * 1024 ** 2);
  } finally {
    counter?.close();
    child.stdin.end();
    child.kill();
    await child.exited;
    await rm(root, { recursive: true, force: true });
  }
}, 10_000);

test.skipIf(process.platform !== "win32")("prints live speed and keeps the final command summary", async () => {
  const root = await mkdtemp(join(tmpdir(), "adb-bulk-live-test-"));
  try {
    const monitor = Bun.fileURLToPath(new URL("../../src/forced-progress.ts", import.meta.url));
    const script = `
      import { pullWithWindowsSpeed } from ${JSON.stringify(monitor.replaceAll("\\", "/"))};
      const writer = \`
        process.stdout.write("[ 75%] source: 20%\\\\r");
        await Bun.sleep(120);
        await Bun.write(Bun.argv.at(-1), new Uint8Array(4 * 1024 ** 2));
        await Bun.sleep(220);
        console.log("1 file pulled, 0 skipped.");
      \`;
      process.exitCode = await pullWithWindowsSpeed([process.execPath, "-e", writer, "--", Bun.argv.at(-1)], 0.05);
    `;
    const result = Bun.spawnSync([process.execPath, "-e", script, "--", join(root, "data.bin")], {
      stdout: "pipe", stderr: "pipe", timeout: 5000,
    });
    const output = result.stdout.toString();
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(output).toMatch(/^75% \| (?:[1-9]\d*(?:\.\d+)?|0\.\d*[1-9]\d*) MiB\/s \(approx\.\)$/m);
    expect(output).toContain("1 file pulled, 0 skipped.");
    expect(output).not.toContain("source: 20%");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 10_000);
