/** launchd treats exit 78 (EX_CONFIG) as a bad plist/config and will not restart the job. */
export const EXIT_CONFIG = 78;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}
