/**
 * A spec file as Nova reads it.
 *
 * A spec is the owner's own text: headings declare requirements, and each requirement carries
 * its acceptance criteria and the pointers that say how each one is proven. Nothing here is
 * interpreted beyond the grammar, so a file the owner wrote is read the same way every time.
 */

/** One acceptance criterion, with the pointers that say how it is proven. */
export interface SpecAcceptanceCriterion {
  /** The AC id, such as `FR-101.1`. */
  readonly id: string;
  /** The requirement it sits under, which its id must start with. */
  readonly requirement: string;
  /** The criterion's text, without the Verify pointers. */
  readonly text: string;
  /** The Verify pointers exactly as written; empty when the criterion writes none. */
  readonly verify: readonly string[];
  /** Line in the file, so a refusal can name it. */
  readonly line: number;
}

/** One requirement and its acceptance criteria. */
export interface SpecRequirement {
  readonly id: string;
  readonly title: string;
  /** The domain the owner wrote after the middle dot, or null when the heading has none. */
  readonly domain: string | null;
  readonly phase: number;
  /** The prose between the heading and the first AC. */
  readonly text: string;
  readonly line: number;
  readonly acs: readonly SpecAcceptanceCriterion[];
}

/** One thing wrong with a spec file, at the line to fix. */
export interface SpecProblem {
  /** 1-based line in the file. */
  readonly line: number;
  readonly message: string;
}

/** What reading one spec file produced. Problems never hide the requirements that did parse. */
export interface ParsedSpec {
  readonly requirements: readonly SpecRequirement[];
  readonly problems: readonly SpecProblem[];
}

/** The phase a requirement is in when the file says nothing. */
export const DEFAULT_PHASE = 1;

/** A spec file is prose and lists: past this it is refused before it is parsed. */
export const MAX_SPEC_BYTES = 1024 * 1024;

/** Every form a Verify pointer may take, for the refusal that lists them. */
export const VERIFY_FORMS = 'auto, manual, exit <text>, check:<name> or a T-id';
