/**
 * One owner decision, made in whatever terminal this process was handed.
 *
 * The tests run it twice: once through `script`, which gives it a pseudo-terminal, and once
 * without one. It is not reachable from an installed nova; it only runs when its environment
 * flag is set.
 */
import { decideInTerminal } from '../../src/cli/terminal-decision.ts';
import { toNovaError } from '../../src/core/errors.ts';
import { PROBE_KIND } from './probe.ts';

if (process.env['NOVA_TERMINAL_PROBE'] === '1') {
  try {
    await decideInTerminal({
      kind: PROBE_KIND,
      subject: 'probe-subject',
      input: { note: 'typed in a terminal' },
    });
  } catch (error) {
    const failure = toNovaError(error);
    process.stderr.write(`nova: ${failure.message}\n`);
    process.exitCode = failure.exitCode;
  }
}
