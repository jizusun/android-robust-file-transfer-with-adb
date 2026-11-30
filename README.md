# ADB bulk copy CLI

A Bun CLI for bulk Android file copies over ADB, with rsync-style arguments and output.

## Setup

Install mise and Android Platform Tools. ADB must be available on `PATH`, set with `ADB_PATH`, or provided with `--adb`.

From the project directory, install the pinned Bun version and run a copy:

```sh
mise trust .mise.toml
mise install
mise exec -- bun run src/cli.ts -av --info=progress2 adb:/sdcard/DCIM ./DCIM-backup
```

In this example the copy lands in `./DCIM-backup/DCIM`. Use `adb:/sdcard/DCIM/` with a trailing slash to put the contents directly in `./DCIM-backup`. Reuse the same source and destination arguments to update a partial or existing copy. The `adb:` prefix is optional. When `adb devices` lists more than one device, set `ANDROID_SERIAL` to the serial you want to use.

## Run with bunx

To try the current PR from any directory with Bun and ADB installed, run:

```sh
bunx --package "github:jizusun/android-robust-file-transfer-with-adb#feature/adb-bulk-copy" adb-bulk --help
```

Replace `--help` with `-av adb:/sdcard/DCIM ./DCIM-backup` to start the copy.

## CLI options

```text
-a, --archive             Copy recursively and preserve timestamps and modes where ADB supports them
-r, --recursive           Copy directories recursively (the default)
-v, --verbose             List planned file paths
    --info=progress2      Show whole-copy progress (alias: --progress)
    --stats               Show file count and byte totals
    --size-only           Ignore modification time when updating an existing backup
-s, --source PATH          Named alternative to a positional source
-d, --destination PATH     Named alternative to a positional destination
    --adb PATH             ADB executable or command on PATH
    --interval-seconds N   Progress update interval (default: 5)
-n, --dry-run              Preview a bulk copy without writing files
    --force-bulk           Overwrite with one pull, without scanning or repair
    --preflight            Check estimated space before copying
    --verify               Compare file paths and sizes after copying
    --verify-only          Check an existing folder without copying
    --repair               Copy missing or wrong-size files into an existing folder
    --source-cache [PATH]  Save or reuse the Android file list with repair
    --refresh-source-cache
                           Rescan Android and refresh the saved list
-h, --help                 Show help
```

For example, to copy a different Android folder:

```sh
mise exec -- bun run src/cli.ts -av adb:/sdcard/Pictures ./Pictures-backup
```

A new or empty target uses one bulk `adb pull`. An existing backup skips files with matching sizes and modification times and recopies changed or missing files in batches. It preserves local extras. ADB transfers whole files. Windows filenames that exceed ADB's path limit are pulled under a short temporary name before being placed at the original path.

Use `--force-bulk` to overwrite matching files regardless of their metadata:

```sh
adb-bulk --force-bulk adb:/sdcard/DCIM ./DCIM-backup
```

Forced mode runs one `adb pull` and skips the CLI's scans and repair logic. On Windows it estimates live speed from ADB's process write counters and shows the overall ADB percentage when available. Use `--interval-seconds` to adjust the update interval. Outside Windows, ADB shows its native progress. On Windows forced mode also uses extended-length paths for long filenames. A contents-only copy uses a temporary directory junction where supported.

## Preview a bulk copy

```sh
adb-bulk -avn --stats adb:/sdcard/DCIM ./DCIM-backup
```

Dry run checks the destination and lists the Android source to report the planned output folder, file count, and total bytes. For an existing backup, it runs the same update comparison as a real copy. It creates no folders and starts no pull. Add `--preflight` to check free space, or `--verify` to show where verification would happen in the real copy.

## Fast verification

Check free space, copy, then compare the copied files against the source list captured before the transfer:

```sh
adb-bulk -av --info=progress2 --preflight --verify adb:/sdcard/DCIM ./DCIM-backup
```

To verify an existing backup, reuse the source and destination from the copy command:

```sh
adb-bulk --verify-only adb:/sdcard/DCIM ./DCIM-backup
```

Copy, dry run, verification, and repair resolve the backup folder the same way. Both `adb:/sdcard/DCIM ./DCIM-backup` and `adb:/sdcard/DCIM/ ./DCIM-backup/DCIM` use `./DCIM-backup/DCIM`. If you previously passed the exact backup folder to verification or repair, add a trailing slash to the Android source.

Verification compares relative paths and sizes of regular files. `--verify-only` reports missing, extra, and differently sized files. After an update, `--verify` checks the source files and allows local extras. A size check cannot detect changes that leave the file size unchanged.

The CLI lists paths before reading file metadata. As soon as the list is ready, it shows the total and remaining file counts. While reading metadata, it also shows the last scanned path. Updates appear every five seconds by default. Use `--interval-seconds` to change the interval.

To continue an interrupted copy, reuse the original paths with `--repair`:

```sh
adb-bulk --repair adb:/sdcard/DCIM ./DCIM-backup
```

Repair compares paths and sizes, pulls only missing or differently sized files, and checks each staged file before placing it in the backup. Matching files and local extras are preserved. The final check rereads only the repaired files. Run repair while the source and backup are idle.

For repeated repairs against the same phone and folder, save the source list outside the backup:

```sh
adb-bulk --repair adb:/sdcard/DCIM ./DCIM-backup --source-cache
```

The default cache lives in the app's cache directory, for example `%LOCALAPPDATA%\adb-bulk\cache` on Windows. The CLI prints the full file path. To choose a different location, pass a path outside the backup after `--source-cache`. Running the same command again reuses the saved list and checks the local files again. Add `--refresh-source-cache` after files on the phone are added, removed, or changed, or omit the cache option to scan the phone afresh.

## Development

`lib/` contains argument parsing, progress math, file-list parsing and comparison, repair planning, and the cache format. These functions take plain inputs. The launcher, ADB subprocesses, filesystem access, and workflows live in `src/`.

The test suite follows a pyramid:

- `tests/unit/` covers `lib/` with plain inputs.
- `tests/integration/` runs the real launcher and tests filesystem operations in temporary directories.
- `tests/e2e/` launches the CLI with real ADB and verifies file contents on a phone or emulator.

Run the unit and integration tests with:

```sh
mise exec -- bun test
```

Run `mise exec -- bun run test:coverage` to measure `lib/` through its unit tests. The coverage run requires 100% line and function coverage. Run the integration and device tests separately to exercise the code in `src/`.

To run the device test, use `adb devices` to find an authorized phone or emulator, then set `ADB_E2E_SERIAL` to its serial and run `mise exec -- bun test tests/e2e`. The test copies two temporary files from the selected device, checks their contents, and exercises repair after simulating a partial backup. It cleans up afterward. Without a serial, Bun skips the device test.
