import { dlopen, FFIType, ptr } from "bun:ffi";

const { symbols } = dlopen("kernel32.dll", {
  OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
  GetProcessIoCounters: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
});

export function openWindowsWriteCounter(pid: number): { read(): number | null; close(): void } | null {
  const queryLimitedInformation = 0x1000;
  const handle = symbols.OpenProcess(queryLimitedInformation, 0, pid);
  if (!handle) return null;
  const counters = new BigUint64Array(6);
  const writeTransferCount = 4; // IO_COUNTERS.WriteTransferCount
  return {
    read() {
      if (!symbols.GetProcessIoCounters(handle, ptr(counters))) return null;
      return Number(counters[writeTransferCount]);
    },
    close() {
      symbols.CloseHandle(handle);
    },
  };
}
