import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveAdb } from "../../src/adb";

const serial = process.env.ADB_E2E_SERIAL?.trim();
const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));

test.skipIf(!serial)("copies real files from an ADB device", async () => {
  const adb = resolveAdb();
  const local = await mkdtemp(join(tmpdir(), "adb-bulk-e2e-"));
  const remote = `/data/local/tmp/adb-bulk-e2e-${randomUUID()}`;
  const fixture = join(local, "payload.bin");
  const note = join(local, "notes.txt");
  const contents = Buffer.from(Array.from({ length: 8192 }, (_, index) => index % 256));
  const text = "ADB end-to-end test\n";
  const destination = join(local, "copy with spaces");

  function runAdb(...args: string[]) {
    const result = Bun.spawnSync([adb, "-s", serial!, ...args], {
      stdout: "pipe", stderr: "pipe", timeout: 15_000,
    });
    if (result.exitCode !== 0) {
      throw new Error(`adb ${args[0]} failed: ${result.stderr.toString().trim()}`);
    }
    return result.stdout.toString().trim();
  }

  let seeded = false;
  try {
    expect(runAdb("get-state")).toBe("device");
    await writeFile(fixture, contents);
    await writeFile(note, text);
    runAdb("shell", "mkdir", "-p", `${remote}/nested`);
    seeded = true;
    runAdb("push", fixture, `${remote}/nested/payload.bin`);
    runAdb("push", note, `${remote}/nested/notes.txt`);

    const runArgs = (...args: string[]) => Bun.spawnSync([
      process.execPath, cli, "--adb", adb, ...args,
    ], {
      env: { ...process.env, ANDROID_SERIAL: serial },
      stdout: "pipe", stderr: "pipe", timeout: 30_000,
    });
    const runCli = (folder: string, ...flags: string[]) =>
      runArgs("--source", remote, "--destination", folder, ...flags);
    const previewParent = join(local, "preview only");
    const previewTarget = join(previewParent, "backup");
    const dryRun = runArgs("-avn", `adb:${remote}`, previewTarget, "--preflight", "--verify", "--stats");
    const preview = dryRun.stdout.toString();
    expect(dryRun.exitCode, dryRun.stderr.toString() + preview).toBe(0);
    expect(preview).toContain(`Dry run: 2 files, ${contents.length + Buffer.byteLength(text)} bytes to copy.`);
    expect(preview).toContain(join(previewTarget, posix.basename(remote)));
    expect(preview).toContain("Preflight:");
    expect(preview).toContain("Verification would compare file paths and sizes after the copy.");
    expect(preview).toContain(`${posix.basename(remote)}/nested/notes.txt`);
    expect(preview).toContain("Number of regular files to transfer: 2");
    expect(preview).toContain("(DRY RUN)");
    await expect(lstat(previewParent)).rejects.toMatchObject({ code: "ENOENT" });
    await mkdir(destination);
    await writeFile(join(destination, "unrelated.txt"), "outside the backup");
    const copy = runCli(destination, "--preflight", "--verify");
    expect(copy.exitCode, copy.stderr.toString() + copy.stdout.toString()).toBe(0);
    expect(copy.stdout.toString()).toContain("Copy complete.");
    expect(copy.stdout.toString()).toMatch(/\| 2 files \|/);
    expect(copy.stdout.toString()).toContain("Preflight:");
    expect(copy.stdout.toString()).toContain("Scanning Android source: 0/2 files, 2 remaining.");
    expect(copy.stdout.toString()).not.toContain("total pending");
    expect(copy.stdout.toString()).toMatch(/Scanning Android source: 2\/2 files, 0 remaining, last scanned "/);
    expect(copy.stdout.toString()).toMatch(/Scanning local folder: 2\/2 files, 0 remaining, last scanned "/);
    expect(copy.stdout.toString()).toContain("Verified 2 files by path and size.");
    const contentsTarget = join(local, "contents only");
    const contentsCopy = runArgs("-av", `adb:${remote}/`, contentsTarget, "--verify", "--info=progress2", "--stats");
    const contentsLog = contentsCopy.stdout.toString();
    expect(contentsCopy.exitCode, contentsCopy.stderr.toString() + contentsLog).toBe(0);
    expect(contentsLog).toContain("receiving file list ... done");
    expect(contentsLog).toContain("Number of regular files transferred: 2");
    expect(contentsLog).toMatch(/100%.*MiB\/s/);
    expect(await readFile(join(contentsTarget, "nested", "payload.bin"))).toEqual(contents);
    const copied = join(destination, posix.basename(remote));
    expect(await readFile(join(copied, "nested", "payload.bin"))).toEqual(contents);
    const payloadPath = join(copied, "nested", "payload.bin");
    const notesPath = join(copied, "nested", "notes.txt");
    expect(await readFile(notesPath, "utf8")).toBe(text);
    const verify = runCli(destination, "--verify-only");
    expect(verify.exitCode, verify.stderr.toString()).toBe(0);
    expect(verify.stdout.toString()).toContain("Verified 2 files by path and size.");
    const exact = runArgs("--verify-only", `adb:${remote}/`, copied);
    expect(exact.exitCode, exact.stderr.toString()).toBe(0);
    expect(exact.stdout.toString()).toContain("Verified 2 files by path and size.");
    const wrongLevel = runCli(copied, "--verify-only");
    expect(wrongLevel.exitCode).toBe(1);
    expect(wrongLevel.stderr.toString()).toContain("trailing slash");
    expect(wrongLevel.stdout.toString()).not.toContain("Scanning Android source");
    const beforeForce = await stat(payloadPath);
    await writeFile(payloadPath, Buffer.alloc(contents.length));
    await utimes(payloadPath, beforeForce.atime, beforeForce.mtime);
    const forceExtra = join(copied, "force-keep.txt");
    await writeFile(forceExtra, "keep");
    const forced = runArgs("--force-bulk", `adb:${remote}/`, copied);
    expect(forced.exitCode, forced.stderr.toString() + forced.stdout.toString()).toBe(0);
    expect(forced.stdout.toString()).toContain("Forced bulk copy");
    expect(forced.stdout.toString()).not.toMatch(/Scanning|Update plan|Repair/);
    expect(await readFile(payloadPath)).toEqual(contents);
    expect(await readFile(forceExtra, "utf8")).toBe("keep");
    await rm(payloadPath);
    await writeFile(notesPath, "partial");
    const extra = join(copied, "keep.txt");
    await writeFile(extra, "keep");
    const mismatch = runCli(destination, "--verify-only");
    expect(mismatch.exitCode, mismatch.stderr.toString()).toBe(1);
    expect(mismatch.stdout.toString()).toContain('Missing: "nested/payload.bin"');
    expect(mismatch.stdout.toString()).toContain('Size mismatch: "nested/notes.txt"');
    expect(mismatch.stdout.toString()).toContain('Extra: "keep.txt"');
    const sourceCache = join(local, "source cache.json");
    const repair = runCli(destination, "--repair", "--source-cache", sourceCache);
    expect(repair.exitCode, repair.stderr.toString() + repair.stdout.toString()).toBe(0);
    expect(repair.stdout.toString()).toContain("Repaired 2/2 files.");
    expect(await readFile(payloadPath)).toEqual(contents);
    expect(await readFile(notesPath, "utf8")).toBe(text);
    expect(await readFile(extra, "utf8")).toBe("keep");
    const cached = runArgs("--repair", `adb:${remote}/`, copied, "--source-cache", sourceCache);
    expect(cached.exitCode, cached.stderr.toString() + cached.stdout.toString()).toBe(0);
    expect(cached.stdout.toString()).toContain("Using cached Android source list");
    expect(cached.stdout.toString()).toContain("Repair plan: 0");
    expect(cached.stdout.toString()).toContain("Repair 3/4: No files need copying.");

    const previous = "previous local file";
    await writeFile(payloadPath, previous);
    runAdb("push", note, `${remote}/nested/payload.bin`);
    const stale = runCli(destination, "--repair", "--source-cache", sourceCache);
    expect(stale.exitCode).toBe(1);
    expect(stale.stderr.toString()).toContain("Unexpected size for staged file");
    expect(await readFile(payloadPath, "utf8")).toBe(previous);
    const refreshed = runCli(destination, "--repair", "--source-cache", sourceCache, "--refresh-source-cache");
    expect(refreshed.exitCode, refreshed.stderr.toString() + refreshed.stdout.toString()).toBe(0);
    expect(await readFile(payloadPath, "utf8")).toBe(text);
  } finally {
    try {
      if (seeded) runAdb("shell", "rm", "-r", remote);
    } finally {
      await rm(local, { recursive: true, force: true });
    }
  }
}, 120_000);

test.skipIf(!serial)("previews and updates an existing backup, including Windows long paths", async () => {
  const adb = resolveAdb();
  const local = await mkdtemp(join(tmpdir(), "adb-bulk-update-"));
  const remote = `/data/local/tmp/adb-bulk-update-${randomUUID()}`;
  const fixture = join(local, "fixture.txt");
  const target = join(local, "backup with a deliberately long directory name");
  const longName = "long-".repeat(42) + ".txt";
  const runAdb = (...args: string[]) => {
    const result = Bun.spawnSync([adb, "-s", serial!, ...args], { stdout: "pipe", stderr: "pipe", timeout: 15_000 });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  };
  const runCli = (...flags: string[]) => Bun.spawnSync(
    [process.execPath, cli, "--adb", adb, ...flags, `adb:${remote}/`, target],
    { env: { ...process.env, ANDROID_SERIAL: serial }, stdout: "pipe", stderr: "pipe", timeout: 45_000 },
  );
  try {
    runAdb("shell", "mkdir", remote);
    await writeFile(fixture, "AAA");
    runAdb("push", fixture, `${remote}/${longName}`);
    runAdb("shell", "touch", "-m", "-t", "202501010101.01", `${remote}/${longName}`);
    const fresh = runCli("-av", "--verify");
    expect(fresh.exitCode, fresh.stderr.toString() + fresh.stdout.toString()).toBe(0);
    if (process.platform === "win32") {
      expect(fresh.stdout.toString()).toContain("ADB hit a Windows path length limit");
      expect(fresh.stdout.toString()).toContain("Using a short temporary name");
    }
    const copiedFile = join(target, longName);
    expect(await readFile(copiedFile, "utf8")).toBe("AAA");
    const extra = join(target, "local-only.txt");
    await writeFile(extra, "keep");

    await writeFile(fixture, "BBB");
    runAdb("push", fixture, `${remote}/${longName}`);
    runAdb("shell", "touch", "-m", "-t", "202601010101.01", `${remote}/${longName}`);
    const dryRun = runCli("-avn", "--stats");
    expect(dryRun.exitCode, dryRun.stderr.toString()).toBe(0);
    expect(dryRun.stdout.toString()).toContain("Update plan: 1 files, 3 bytes to copy.");
    expect(dryRun.stdout.toString()).toContain("(DRY RUN)");
    expect(await readFile(copiedFile, "utf8")).toBe("AAA");
    const sizeOnly = runCli("-an", "--size-only");
    expect(sizeOnly.exitCode, sizeOnly.stderr.toString()).toBe(0);
    expect(sizeOnly.stdout.toString()).toContain("Update plan: 0 files");
    const updated = runCli("-av", "--verify");
    expect(updated.exitCode, updated.stderr.toString() + updated.stdout.toString()).toBe(0);
    expect(updated.stdout.toString()).toContain("Update plan: 1 files, 3 bytes to copy.");
    expect(await readFile(copiedFile, "utf8")).toBe("BBB");
    expect(await readFile(extra, "utf8")).toBe("keep");
    const unchanged = runCli("-an");
    expect(unchanged.exitCode, unchanged.stderr.toString()).toBe(0);
    expect(unchanged.stdout.toString()).toContain("Update plan: 0 files");
    if (process.platform === "win32") {
      await writeFile(fixture, "CCC");
      runAdb("push", fixture, `${remote}/${longName}`);
      const forced = runCli("--force-bulk");
      expect(forced.exitCode, forced.stderr.toString() + forced.stdout.toString()).toBe(0);
      expect(forced.stdout.toString()).not.toMatch(/Scanning|Update plan|incremental copy/);
      expect(await readFile(copiedFile, "utf8")).toBe("CCC");
      const named = Bun.spawnSync(
        [process.execPath, cli, "--adb", adb, "--force-bulk", `adb:${remote}`, target],
        { env: { ...process.env, ANDROID_SERIAL: serial }, stdout: "pipe", stderr: "pipe", timeout: 45_000 },
      );
      expect(named.exitCode, named.stderr.toString() + named.stdout.toString()).toBe(0);
      expect(await readFile(join(target, posix.basename(remote), longName), "utf8")).toBe("CCC");
    }
  } finally {
    try {
      runAdb("shell", "rm", "-r", remote);
    } finally {
      await rm(local, { recursive: true, force: true });
    }
  }
}, 120_000);
