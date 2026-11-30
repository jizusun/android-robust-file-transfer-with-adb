#!/usr/bin/env bun
import { parseOptions, usage } from "../lib/cli";
import { runCopy } from "./copy";
import { sourceCacheDirectory } from "./source-cache";

if (import.meta.main) {
  try {
    const options = parseOptions(Bun.argv.slice(2), sourceCacheDirectory());
    if (options.help) console.log(usage);
    else process.exitCode = await runCopy(options);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
