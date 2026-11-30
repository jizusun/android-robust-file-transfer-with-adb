import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { getDeviceSerial, getTotalBytes, isDeviceReady, resolveAdb, startAdbPull } from "../../lib/adb";
import { pullRepairBatch } from "../../lib/repair";
import { readRemoteManifest } from "../../lib/verify";

afterEach(() => mock.restore());

function fakeChild(stdout: string | string[], stderr = "", code = 0) {
  const chunks = Array.isArray(stdout) ? stdout : [stdout];
  const encode = new TextEncoder();
  return {
    stdout: new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encode.encode(chunk));
        controller.close();
      },
    }),
    stderr: new Blob([stderr]).stream(),
    exited: Promise.resolve(code),
    kill: mock(() => {}),
  };
}

function mockChild(child: ReturnType<typeof fakeChild>) {
  return spyOn(Bun, "spawn").mockReturnValue(child as unknown as ReturnType<typeof Bun.spawn>);
}

test("resolves an existing executable, a named command, and an invalid override", () => {
  expect(resolveAdb(process.execPath)).toBe(process.execPath);
  expect(resolveAdb("custom-adb", "", () => "path/adb")).toBe("path/adb");
  expect(() => resolveAdb("missing-adb", "", () => undefined)).toThrow("ADB executable not found");
  expect(() => resolveAdb("adb-bulk-test-missing-executable", "")).toThrow("ADB executable not found");
});

test("uses the ADB subprocess for device state, serial, and size", async () => {
  const spawn = mockChild(fakeChild("device\n"));
  expect(await isDeviceReady("adb")).toBe(true);
  expect(spawn).toHaveBeenLastCalledWith(["adb", "get-state"], expect.anything());
  spawn.mockReturnValueOnce(fakeChild("offline") as unknown as ReturnType<typeof Bun.spawn>);
  expect(await isDeviceReady("adb")).toBe(false);
  spawn.mockReturnValueOnce(fakeChild("serial-1\n") as unknown as ReturnType<typeof Bun.spawn>);
  expect(await getDeviceSerial("adb")).toBe("serial-1");
  spawn.mockReturnValueOnce(fakeChild("unknown") as unknown as ReturnType<typeof Bun.spawn>);
  await expect(getDeviceSerial("adb")).rejects.toThrow("Could not identify");
  spawn.mockReturnValueOnce(fakeChild("4\t/folder") as unknown as ReturnType<typeof Bun.spawn>);
  expect(await getTotalBytes("adb", "/a'b")).toBe(4096);
  expect(spawn).toHaveBeenLastCalledWith(["adb", "shell", "du -sk '/a'\\''b'"], expect.anything());
  spawn.mockReturnValueOnce(fakeChild("", "", 1) as unknown as ReturnType<typeof Bun.spawn>);
  expect(await getTotalBytes("adb", "/missing")).toBeNull();
});

test("collects transfer output, forwards stop, and surfaces a repair subprocess failure", async () => {
  const child = fakeChild("copied", "message", 7);
  const spawn = mockChild(child);
  const transfer = startAdbPull("adb", "/source", "backup");
  transfer.stop();
  expect(child.kill).toHaveBeenCalledTimes(1);
  expect(await transfer.done).toEqual({ stdout: "copied", stderr: "message", exitCode: 7 });
  expect(spawn).toHaveBeenCalledWith(expect.objectContaining({ cmd: ["adb", "pull", "-a", "/source", "backup"] }));
  spawn.mockReturnValueOnce(fakeChild("done") as unknown as ReturnType<typeof Bun.spawn>);
  await expect(pullRepairBatch("adb", ["/source/a", "/source/b"], "backup")).resolves.toBeUndefined();
  expect(spawn).toHaveBeenLastCalledWith(["adb", "pull", "-a", "/source/a", "/source/b", "backup"], expect.anything());
  spawn.mockReturnValueOnce(fakeChild("", "lost connection", 1) as unknown as ReturnType<typeof Bun.spawn>);
  await expect(pullRepairBatch("adb", ["/source/a"], "backup")).rejects.toThrow("lost connection");
});

test("reads Android file records across stream boundaries", async () => {
  const spawn = mockChild(fakeChild(["3\0./Ca", "mera/a\0", "0\0./b\0"]));
  const progress = mock(() => {});
  expect(await readRemoteManifest("adb", "/remote", progress)).toEqual(new Map([["Camera/a", 3], ["b", 0]]));
  expect(progress).toHaveBeenCalledWith({ scanned: 1, last: "Camera/a" });
  expect(progress).toHaveBeenCalledWith({ scanned: 2, last: "b" });
  expect(spawn).toHaveBeenCalledWith(["adb", "shell", "-T", expect.stringContaining("find . -type f")], expect.anything());
});

test.each([
  ["4\0./partial", "", 0, "Incomplete Android file list"],
  ["4\0", "", 0, "Incomplete Android file list"],
  ["-4\0./file\0", "", 0, "Invalid entry"],
  ["", "permission denied", 1, "permission denied"],
  ["", "", 1, "Could not list source files on Android"],
])("rejects an invalid or failed Android file stream", async (stdout, stderr, code, error) => {
  mockChild(fakeChild(stdout, stderr, code));
  await expect(readRemoteManifest("adb", "/remote")).rejects.toThrow(error);
});
