'use strict';

// Sequence that empties a shell's current input line, so stray keystrokes that
// landed in a freshly spawned tab are not glued in front of a start command.

const { defaultShell } = require('./platform');

const ESC = '\x1b';
const CTRL_U = '\x15';

// PSReadLine (PowerShell / pwsh) binds Esc to RevertLine; cmd.exe's Esc also
// erases the current line.
const ESC_SHELLS = new Set(['powershell', 'pwsh', 'cmd']);
// POSIX / Readline / ZLE shells bind Ctrl+U to kill the current input line
// before the cursor (or the entire line in zsh emacs mode).
const CTRL_U_SHELLS = new Set(['bash', 'zsh', 'sh', 'dash', 'ksh', 'fish', 'ash']);

/**
 * Lowercase shell name without directory, login-shell prefix, or Windows
 * extension, from a name or path written with either separator
 * (e.g. `C:\...\pwsh.exe`, `/bin/zsh`, `-zsh`).
 * @param {unknown} shell
 * @returns {string}
 */
function shellName(shell) {
  if (typeof shell !== 'string') return '';
  const base = shell.trim().split(/[\\/]/).pop() || '';
  return base.replace(/^-+/, '').toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
}

/**
 * Clear-line byte sequence for a given shell.
 * When `shell` is omitted and `opts` supplies a platform/env context, resolves
 * the platform's default shell via `src/platform.js`. When called with an
 * unknown or missing shell and no `opts`, falls back to Ctrl+U (harmless in
 * POSIX line editors, unlike a stray Esc which can trigger vi/meta sequences).
 *
 * @param {unknown} shell shell name or full path, case-insensitive
 * @param {{platform?:string, env?:Record<string, string|undefined>}} [opts]
 * @returns {string} bytes to write to the PTY before a command
 */
function clearLineSequence(shell, opts) {
  let effective = shell;
  if ((effective === undefined || effective === null || effective === '') && opts && (opts.platform || opts.env)) {
    effective = defaultShell(opts);
  }
  const name = shellName(effective);
  if (ESC_SHELLS.has(name)) return ESC;
  if (CTRL_U_SHELLS.has(name)) return CTRL_U;
  return CTRL_U;
}

/**
 * Clear-line byte sequence for the platform's default shell.
 * @param {{platform?:string, env?:Record<string, string|undefined>}} [opts]
 * @returns {string}
 */
function clearLineForPlatform(opts = {}) {
  return clearLineSequence(defaultShell(opts));
}

module.exports = { clearLineSequence, clearLineForPlatform, shellName, ESC, CTRL_U };
