/**
 * One passphrase command, run in whatever terminal this process was handed.
 *
 * The tests run it twice: once through `script`, which gives it a pseudo-terminal, and once
 * without one. It is not reachable from an installed nova; it only runs when its environment
 * flag is set.
 */
import { main } from '../../src/cli/run.ts';
import { processStreams } from '../../src/cli/output.ts';

if (process.env['NOVA_PASSPHRASE_PROBE'] === '1') {
  const verb = process.env['NOVA_PASSPHRASE_VERB'] ?? 'set';
  process.exitCode = await main(['passphrase', verb], processStreams, process.env);
}
