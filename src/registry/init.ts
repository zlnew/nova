/**
 * The starter config `nova init` writes.
 *
 * One profile named `standard` with no checks and no rules: the owner names real checks
 * before the first run. `allowed_paths` is left out on purpose, which means every path is
 * allowed; an empty list would allow none. The file is fixed text, so running the command
 * twice writes the same bytes and the second run is refused rather than merged.
 */
export const STARTER_CONFIG = `version: 1
specs: []
default_profile: standard
checks: {}
profiles:
  standard:
    checks: []
    owner_review: false
    test_patterns: {}
rules: []
`;
