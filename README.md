# ADB bulk copy CLI

A Bun CLI for bulk Android file copies over USB with `adb pull`. It reports approximate size, speed, file count, and elapsed time every five seconds.

## Setup

Install mise and Android Platform Tools. ADB must be available on `PATH`, set with `ADB_PATH`, or provided with `--adb`.

From the project directory, install the pinned Bun version and run a copy:

```sh
mise trust .mise.toml
mise install
mise exec -- bun run src/cli.ts --source /sdcard/DCIM --destination ./DCIM-backup
```

The source and destination are required. Relative destination paths resolve from the current working directory. The destination must be empty. ADB creates the source folder inside it, such as `./DCIM-backup/DCIM` in the example above.

## Run with bunx

To try the current PR from any directory with Bun and ADB installed, run:

```sh
bunx --package "github:jizusun/android-robust-file-transfer-with-adb#feature/adb-bulk-copy" adb-bulk --help
```

Replace `--help` with `--source /sdcard/DCIM --destination ./DCIM-backup` to start the copy.

## CLI options

```text
-s, --source PATH          Android folder to copy
-d, --destination PATH     Empty local destination folder
    --adb PATH             ADB executable or command on PATH
    --interval-seconds N   Progress update interval (default: 5)
    --preflight            Check estimated space before copying
    --verify               Compare file paths and sizes after copying
    --verify-only          Check an existing folder without copying
-h, --help                 Show help
```

For example, to copy a different Android folder:

```sh
mise exec -- bun run src/cli.ts --source /sdcard/Pictures --destination ./Pictures-backup
```

This uses plain `adb pull`; it does not resume partial files or skip files on rerun. Speed and progress are estimates based on files appearing locally.

## Fast verification

Check free space, copy, then compare the copied files against the source list captured before the transfer:

```sh
adb-bulk -s /sdcard/DCIM -d ./DCIM-backup --preflight --verify
```

To verify an existing backup, pass the folder that directly contains the copied files. In this example, ADB created `DCIM` inside `DCIM-backup`:

```sh
adb-bulk -s /sdcard/DCIM -d ./DCIM-backup/DCIM --verify-only
```

Verification compares relative paths and sizes of regular files. It reports missing, extra, and differently sized files and returns exit code 1 if they differ. This check cannot detect changes that leave the file size unchanged.

The CLI logs the source and destination scans, each scan's file count and total bytes, and when the comparison starts. While a scan is running, it reports elapsed time every five seconds by default. Use `--interval-seconds` to change the interval.

## Development

The test suite follows a pyramid:

- `tests/unit/` covers argument parsing, ADB lookup, and progress calculations without a device.
- `tests/integration/` exercises the copy workflow with a real temporary directory and controlled ADB responses.
- `tests/e2e/` launches the CLI with real ADB and verifies file contents on a phone or emulator.

Run the unit and integration tests with:

```sh
mise exec -- bun test
```

To run the device test, use `adb devices` to find an authorized phone or emulator, then set `ADB_E2E_SERIAL` to its serial and run `mise exec -- bun test tests/e2e`. The test writes two temporary files to the selected device, copies them with the CLI, compares their contents, and cleans up. Without a serial, Bun skips the device test.
