/** launchd treats exit 78 (EX_CONFIG) as a bad plist/config and will not restart the job. */
export const EXIT_CONFIG = 78;

export class ConfigError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ConfigError";
  }
}

/** Missing or invalid config is launchd exit 78 so the job is not respawned. */
export function exitCodeForStartupError(error: unknown): number | undefined {
  return error instanceof ConfigError ? EXIT_CONFIG : undefined;
}
