/**
 * One secret line, typed into a terminal, with no echo.
 *
 * A passphrase read with the ordinary line editor is echoed onto the screen, which puts it in
 * scrollback and in anything capturing the terminal. This reader puts the terminal in raw mode
 * first, so the characters reach the program and nothing else, and keeps the line out of every
 * stream it writes.
 */
import { decisionRefusedError } from '../core/errors.ts';

/** Thrown when the owner abandons the prompt with Ctrl-C or Ctrl-D. */
function cancelled(): Error {
  return decisionRefusedError(
    'The passphrase was not entered.',
    'Run the command again when you are ready to type it.',
  );
}

/**
 * Asks for one line without echoing it. The caller has already proven both ends are a
 * terminal; a passphrase is never read from a pipe.
 */
export function promptSecret(
  prompt: string,
  input: typeof process.stdin = process.stdin,
  output: typeof process.stdout = process.stdout,
): Promise<string> {
  if (input.isTTY !== true || typeof input.setRawMode !== 'function') {
    throw decisionRefusedError(
      'A passphrase can only be typed in an interactive terminal.',
      'Run the command in your terminal.',
    );
  }

  return new Promise<string>((resolve, reject) => {
    let value = '';
    let done = false;

    const finish = (error?: Error): void => {
      if (done) return;
      done = true;
      input.setRawMode?.(false);
      input.removeListener('data', onData);
      input.removeListener('error', onError);
      input.pause();
      output.write('\r\n');
      if (error !== undefined) reject(error);
      else resolve(value);
    };

    const onError = (error: Error): void => finish(error);

    const onData = (chunk: string): void => {
      for (const character of chunk) {
        const code = character.codePointAt(0) ?? 0;
        if (character === '\r' || character === '\n') {
          finish();
          return;
        }
        if (code === 3 || code === 4) {
          finish(cancelled());
          return;
        }
        if (code === 8 || code === 127) {
          value = value.slice(0, Math.max(0, value.length - 1));
          continue;
        }
        // Control characters and escape sequences carry no passphrase character.
        if (code < 32 || code === 27) continue;
        value += character;
      }
    };

    input.setEncoding('utf8');
    input.on('data', onData);
    input.on('error', onError);
    input.setRawMode(true);
    input.resume();
    output.write(prompt);
  });
}
