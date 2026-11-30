import { formatForcedSpeed, parseAdbProgress } from "../lib/progress";
import { openWindowsWriteCounter } from "./windows-io";

async function readAdbLines(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void) {
  let pending = "";
  for await (const chunk of stream.pipeThrough(new TextDecoderStream())) {
    const lines = (pending + chunk).split(/[\r\n]+/);
    pending = lines.pop()!;
    for (const line of lines) if (line.trim()) onLine(line);
  }
  if (pending.trim()) onLine(pending);
}

export async function pullWithWindowsSpeed(command: string[], intervalSeconds: number): Promise<number> {
  const child = Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const counter = openWindowsWriteCounter(child.pid);
  let previousBytes = counter?.read() ?? null;
  let previousTime = performance.now();
  let percent: number | null = null;
  const forward = (write: (line: string) => void) => (line: string) => {
    const value = parseAdbProgress(line);
    if (value === null || previousBytes === null) write(line);
    else percent = value;
  };
  const timer = setInterval(() => {
    const bytes = counter?.read() ?? null;
    if (bytes === null) return;
    const now = performance.now();
    if (previousBytes !== null) {
      console.log(formatForcedSpeed(bytes, previousBytes, (now - previousTime) / 1000, percent));
    }
    previousBytes = bytes;
    previousTime = now;
  }, intervalSeconds * 1000);
  try {
    const [exitCode] = await Promise.all([
      child.exited,
      readAdbLines(child.stdout, forward(console.log)),
      readAdbLines(child.stderr, forward(console.error)),
    ]);
    return exitCode;
  } finally {
    clearInterval(timer);
    counter?.close();
  }
}
