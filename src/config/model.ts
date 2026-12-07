/**
 * The settings one repo's `nova.yaml` binds.
 *
 * Everything here is a value the owner wrote: no branch, profile or check name is built
 * into Nova, and no default rule exists. A config is read, validated and stored whole, so
 * anything that applies checks, profiles or rules reads one approved version of this shape.
 */

/** The file the config lives in, at the top of a repo. */
export const CONFIG_FILE = 'nova.yaml';

/** Who merges a PR into the rule's target. */
export type Merger = 'nova' | 'owner';

/** How a PR is merged. Only a rule that names Nova has to say. */
export type MergeMethod = 'merge' | 'squash' | 'rebase';

/** The waiver expiry a config that names none binds: fourteen days. */
export const DEFAULT_WAIVER_DAYS = 14;

/** The shortest and longest waiver expiry a config may name, in days. */
export const MIN_WAIVER_DAYS = 1;
export const MAX_WAIVER_DAYS = 90;

/** How a check's report is read back. */
export type ReportFormat = 'junit' | 'go-test-json' | 'none';

/** One named check a profile may run. */
export interface ConfigCheck {
  readonly name: string;
  /** The command; it writes its report where `NOVA_REPORT` names. */
  readonly run: string;
  /** Run before `run`, in the same timeout budget. */
  readonly setup: string | null;
  readonly timeout_seconds: number;
  /** Names only: the values come from the service environment. */
  readonly env: readonly string[];
  readonly report: ReportFormat;
  /** One line, shown beside the check in every report. */
  readonly proves: string;
  /** Changes to these files trip the config-change gate. */
  readonly files: readonly string[];
}

/** One named set of checks, paths and review habits. */
export interface ConfigProfile {
  readonly name: string;
  /** Empty means the checks gate cannot pass. */
  readonly checks: readonly string[];
  /** Null means no restriction: every path is allowed. */
  readonly allowed_paths: readonly string[] | null;
  readonly owner_review: boolean;
  /** Per-language overrides, keyed as the language table names them. */
  readonly test_patterns: Readonly<Record<string, unknown>>;
}

/** One line of the ordered rule list. */
export interface ConfigRule {
  /** Globs of the PR's source branch. */
  readonly source: readonly string[];
  /** Globs of the branch it merges into. */
  readonly target: readonly string[];
  readonly merger: Merger;
  readonly profile: string;
  readonly method: MergeMethod | null;
}

/** A whole config, as one approved version binds it. */
export interface Config {
  readonly version: 1;
  /** Repo-relative globs of the spec files. */
  readonly specs: readonly string[];
  /**
   * Globs of branches no task may use as its source.
   *
   * Empty when the owner protects nothing beyond the default branch, which no task may use
   * whatever this says.
   */
  readonly protected_sources: readonly string[];
  /** The profile a PR gets when no rule matches. */
  readonly default_profile: string;
  readonly lease_hours: number;
  /** How often the poller asks GitHub. */
  readonly poll_seconds: number;
  readonly waiver_days: number;
  readonly checks: Readonly<Record<string, ConfigCheck>>;
  readonly profiles: Readonly<Record<string, ConfigProfile>>;
  /** Tried in order; the first match decides. */
  readonly rules: readonly ConfigRule[];
}
