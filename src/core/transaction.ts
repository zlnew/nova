/**
 * Mutating core operations run here so a dry run can never persist anything.
 *
 * A dry run executes the same code path inside a real transaction and then
 * throws a private sentinel, so the rollback does the discarding: validation,
 * sequencing and event writes all happen, nothing stays.
 */
import type { DatabaseSync } from 'node:sqlite';
import { withTx } from '../store/db.ts';
import { NovaError } from './errors.ts';

class DryRunRollback {
  readonly value: unknown;

  constructor(value: unknown) {
    this.value = value;
  }
}

/**
 * Runs `fn` in a transaction that commits, or in a transaction that is rolled
 * back after `fn` returns when `dryRun` is set. Either way `fn` sees the same
 * transactional database.
 */
export function runMutation<T>(db: DatabaseSync, dryRun: boolean, fn: (db: DatabaseSync) => T): T {
  if (!dryRun) return withTx(db, fn);

  try {
    withTx(db, (tx) => {
      throw new DryRunRollback(fn(tx));
    });
  } catch (error) {
    if (error instanceof DryRunRollback) return error.value as T;
    throw error;
  }

  throw new NovaError('INTERNAL', 'the dry-run transaction did not roll back');
}
