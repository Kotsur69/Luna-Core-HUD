'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { clearLineSequence, clearLineForPlatform, shellName } = require('../src/shellClearLine');

test('powershell clears with Esc', () => {
  assert.equal(clearLineSequence('powershell.exe'), '\x1b');
  assert.equal(clearLineSequence('PowerShell'), '\x1b');
});

test('pwsh clears with Esc, by name and by path', () => {
  assert.equal(clearLineSequence('pwsh'), '\x1b');
  assert.equal(clearLineSequence('C:\\Program Files\\PowerShell\\7\\PWSH.EXE'), '\x1b');
});

test('bash and zsh clear with Ctrl+U, by name and by path', () => {
  assert.equal(clearLineSequence('bash'), '\x15');
  assert.equal(clearLineSequence('/bin/bash'), '\x15');
  assert.equal(clearLineSequence('/usr/bin/zsh'), '\x15');
  assert.equal(clearLineSequence('sh'), '\x15');
});

test('cmd clears with Esc', () => {
  assert.equal(clearLineSequence('cmd.exe'), '\x1b');
  assert.equal(clearLineSequence('C:\\Windows\\System32\\cmd.exe'), '\x1b');
});

test('unknown or missing shell falls back to Ctrl+U', () => {
  assert.equal(clearLineSequence('fish'), '\x15');
  assert.equal(clearLineSequence(''), '\x15');
  assert.equal(clearLineSequence(undefined), '\x15');
});

test('macOS / POSIX zsh, bash, and login-shell names clear with Ctrl+U', () => {
  assert.equal(shellName('-zsh'), 'zsh');
  assert.equal(shellName('/bin/zsh'), 'zsh');
  assert.equal(shellName('/opt/homebrew/bin/bash'), 'bash');
  assert.equal(clearLineSequence('/bin/zsh'), '\x15');
  assert.equal(clearLineSequence('-zsh'), '\x15');
  assert.equal(clearLineSequence('-bash'), '\x15');
  assert.equal(clearLineSequence('/opt/homebrew/bin/bash'), '\x15');
  assert.equal(clearLineSequence('dash'), '\x15');
});

test('clearLineSequence and clearLineForPlatform resolve default shell via platform.js', () => {
  assert.equal(clearLineSequence(undefined, { platform: 'win32' }), '\x1b');
  assert.equal(clearLineSequence(undefined, { platform: 'darwin', env: {} }), '\x15');
  assert.equal(clearLineSequence(undefined, { platform: 'darwin', env: { SHELL: '/usr/local/bin/pwsh' } }), '\x1b');
  assert.equal(clearLineForPlatform({ platform: 'win32' }), '\x1b');
  assert.equal(clearLineForPlatform({ platform: 'darwin', env: {} }), '\x15');
  assert.equal(clearLineForPlatform({ platform: 'darwin', env: { SHELL: '/bin/bash' } }), '\x15');
});
