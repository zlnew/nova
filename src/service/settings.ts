/**
 * Settings of `nova serve`.
 *
 * They are accepted now and stored with the service identity so `nova status` can report
 * what the process was started with.
 */
export interface ServiceSettings {
  /** Port asked for the local UI listener. */
  readonly ui_port: number;
  /** Verification runs allowed side by side. */
  readonly parallel: number;
  /** Whether desktop notifications are enabled. */
  readonly notify: boolean;
  /** Origins the owner allowed for the UI besides its own address (FR-804.5). */
  readonly allowed_origins?: readonly string[];
}

/** Defaults of `nova serve`. */
export const DEFAULT_SETTINGS: ServiceSettings = {
  ui_port: 7477,
  parallel: 2,
  notify: true,
};
