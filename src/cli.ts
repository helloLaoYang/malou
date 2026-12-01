import { realpathSync } from "node:fs";
import path from "node:path";

import { VERSION } from "./version.js";

export function versionText(): string {
  return `lark-mention ${VERSION}`;
}

/** Flags that finish the process before config is loaded. `--version` exits 0. */
export function earlyExitCode(argv: readonly string[]): number | undefined {
  if (argv.includes("--version")) return 0;
  return undefined;
}

/**
 * True when this module is the process entry.
 * `node dist/index.js` matches the module path.
 * A Node SEA matches `argv[1]` to the executable, including a symlink.
 */
export function shouldStartDaemon(
  argv: readonly string[],
  execPath: string,
  modulePath: string,
): boolean {
  const invoked = argv[1];
  if (!invoked || invoked.startsWith("-")) return false;
  if (sameFile(invoked, execPath)) return true;
  return path.resolve(invoked) === path.resolve(modulePath);
}

function sameFile(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  if (a === b) return true;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}
