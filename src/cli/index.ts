/**
 * CLI entry point: run the dispatcher and exit with its code.
 *
 * Kept apart from the dispatcher so the command frame can be tested without a child process.
 */
import { main } from './run.ts';
import { processStreams } from './output.ts';
import { toNovaError } from '../core/errors.ts';

try {
  process.exitCode = await main(process.argv.slice(2), processStreams);
} catch (error) {
  const failure = toNovaError(error);
  process.stderr.write(`nova: ${failure.message}\n`);
  process.exitCode = failure.exitCode;
}
