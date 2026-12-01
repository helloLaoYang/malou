import { realpathSync, statSync } from "node:fs";
import path from "node:path";

export class CwdNotAllowedError extends Error {
  constructor(
    readonly cwd: string,
    readonly allowedRoot: string,
  ) {
    super(`refusing cwd ${cwd}; it is outside the allowed root ${allowedRoot}`);
    this.name = "CwdNotAllowedError";
  }
}

const CODEX_STATE_DB = "state_5.sqlite";

/** Codex owns this database. This daemon must never open or edit it. */
export function assertNotCodexStateDatabase(filePath: string): void {
  if (path.basename(filePath) === CODEX_STATE_DB) {
    throw new Error(`refusing to touch Codex state database ${filePath}`);
  }
}

/**
 * Resolve `cwd` and require it to be the allowed root or a directory inside it.
 * Symlinks are resolved so a link cannot escape the root.
 */
export function resolveInsideRoot(cwd: string, allowedRoot: string): string {
  const root = realpathIfExists(path.resolve(allowedRoot));
  const target = realpathIfExists(path.resolve(cwd));
  const relative = path.relative(root, target);
  if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) {
    return target;
  }
  throw new CwdNotAllowedError(target, root);
}

function realpathIfExists(input: string): string {
  try {
    const stat = statSync(input);
    if (!stat.isDirectory()) {
      throw new Error(`${input} is not a directory`);
    }
    return realpathSync(input);
  } catch (error) {
    if (error instanceof Error && error.message.includes("not a directory")) throw error;
    throw new Error(`directory does not exist: ${input}`, { cause: error });
  }
}
