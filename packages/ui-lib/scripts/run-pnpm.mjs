import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';

/**
 * Runs pnpm with an argument list and no shell, so a path or a name never becomes shell syntax.
 * `npm_execpath` is the pnpm that started this script, a native binary or a JS entry. Calling it
 * directly also works on Windows, where the `pnpm` on PATH can be a .cmd shim that needs a shell.
 */
export const runPnpm = (args) => {
  const execPath = process.env.npm_execpath ?? '';
  const pnpm = basename(execPath).startsWith('pnpm') ? execPath : 'pnpm';
  if (/\.[cm]?js$/.test(pnpm)) {
    execFileSync(process.execPath, [pnpm, ...args], { stdio: 'inherit' });
  } else {
    execFileSync(pnpm, args, { stdio: 'inherit' });
  }
};
