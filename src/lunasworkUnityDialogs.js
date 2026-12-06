// ============================================================================
// LunaCore - Luna's Work: answer the Unity editor's modal dialogs
// ----------------------------------------------------------------------------
// A native modal dialog in the Unity editor ("The open scene(s) have been
// modified externally - Reload / Ignore") stops its main thread: every
// Pipeline call times out and the playtest fails as "editor busy" until a
// human clicks. src/lunasworkEditorPark.js keeps git from raising that one,
// but a git step outside the park (or an editor that could not be parked)
// still can: run lwmxaxnjmt lost two 30-minute retries to it.
//
// answerEditorDialogs(unityProjectDir) is the backstop a stalled wait calls
// (createWaits onStall, src/lunasworkUnityEditor.js) for the main checkout's
// editor, and the sweep that runs on a timer during a Unity run for the God
// Mode worktree editors only (src/lunasworkDialogSweep.js: the scene worker's
// own editor gets the same dialog when its scene is rebuilt on disk). One PowerShell process:
//   1. finds the Unity.exe whose -projectpath is this project, or a project
//      under one of the given worktree roots (any other editor is never touched)
//   2. lists that editor's visible dialog windows (class #32770): title and
//      button labels
//   3. presses the button KNOWN_DIALOGS names for a dialog whose title it
//      knows (WM_COMMAND posted to the dialog, as a click sends it)
// Any other dialog is only reported, so the timeout message can name it.
//
// The script is a fixed constant sent as -EncodedCommand; the project path
// and the press rules reach it only through environment variables. Every
// failure is an answer ({ok:false, reason}), never a throw.
// ============================================================================

'use strict';

const path = require('path');
const { execFile } = require('child_process');

// Add-Type compiles C# first: about 20 s on a loaded machine (src/fileLockHolder.js).
const SCAN_TIMEOUT_MS = 45 * 1000;
const MAX_DIALOGS = 5;
const MAX_BUTTONS = 6;
const MAX_TEXT = 120;
const PROJECT_ENV = 'LUNA_UNITY_PROJECT_DIR';
const ROOTS_ENV = 'LUNA_UNITY_PROJECT_ROOTS';
const PRESS_ENV = 'LUNA_UNITY_DIALOG_PRESS';
const MAX_ROOTS = 4;
const MAX_PATH_CHARS = 1024;
const NO_EDITOR = 'NOEDITOR';

/**
 * The dialogs answered without a human, and the button pressed. Matched on
 * the exact title and button label (case ignored).
 */
const KNOWN_DIALOGS = Object.freeze([
  // git rewrote a scene the editor has open. The file on disk is the run's
  // checkout, so Reload is right; it drops unsaved scene edits, as parking
  // the editor already does by design (src/lunasworkEditorPark.js).
  Object.freeze({ title: 'The open scene(s) have been modified externally', button: 'Reload' }),
]);

// String.raw: the backslashes reach PowerShell and C# as written.
const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
# Plain text on stderr: with -EncodedCommand PowerShell would otherwise write the error as CLIXML.
trap { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
# A path that does not resolve is null: it matches nothing.
function Get-LunaFullPath([string]$p) {
  try { return [IO.Path]::GetFullPath($p).TrimEnd('\', '/') } catch { return $null }
}
$want = Get-LunaFullPath $env:LUNA_UNITY_PROJECT_DIR
$roots = @(([string]$env:LUNA_UNITY_PROJECT_ROOTS).Split([char]10) | Where-Object { $_ } | ForEach-Object { Get-LunaFullPath $_ } | Where-Object { $_ })
$pids = @()
foreach ($p in @(Get-CimInstance -ClassName Win32_Process -Filter "Name='Unity.exe'")) {
  $m = [regex]::Match([string]$p.CommandLine, '(?i)-projectpath\s+(?:"([^"]+)"|(\S+))')
  if (-not $m.Success) { continue }
  $dir = if ($m.Groups[1].Success) { $m.Groups[1].Value } else { $m.Groups[2].Value }
  # A relative -projectpath would resolve against this script's folder, not Unity's: skipped.
  if (-not [IO.Path]::IsPathRooted($dir)) { continue }
  $full = Get-LunaFullPath $dir
  if (-not $full) { continue }
  # This project, or a project anywhere under one of the worktree roots (God Mode worktrees).
  $hit = $want -and ($full -ieq $want)
  foreach ($r in $roots) { if ($full.StartsWith($r + '\', [StringComparison]::OrdinalIgnoreCase)) { $hit = $true } }
  if ($hit) { $pids += [int]$p.ProcessId }
}
# Before Add-Type: a sweep with no matching editor never pays for the C# compile.
if ($pids.Count -eq 0) { 'NOEDITOR'; return }
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class LunaUnityDialogs {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr h, EnumProc p, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr h);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  const uint WM_COMMAND = 0x0111;
  static string Clean(string s) {
    var sb = new StringBuilder();
    foreach (char c in s) sb.Append(c < (char)32 ? ' ' : c);
    return sb.ToString().Trim();
  }
  static string Text(IntPtr h) { var s = new StringBuilder(512); GetWindowText(h, s, 512); return Clean(s.ToString()); }
  static string Cls(IntPtr h) { var s = new StringBuilder(256); GetClassName(h, s, 256); return s.ToString(); }
  // One line per dialog: D, the button pressed (or empty), the title, the button labels - tab-separated.
  public static string Scan(int[] pids, string[] rules) {
    var wanted = new HashSet<uint>();
    foreach (int p in pids) wanted.Add((uint)p);
    var dialogs = new List<IntPtr>();
    EnumWindows((h, l) => {
      uint pid;
      GetWindowThreadProcessId(h, out pid);
      if (wanted.Contains(pid) && IsWindowVisible(h) && Cls(h) == "#32770") dialogs.Add(h);
      return true;
    }, IntPtr.Zero);
    string tab = ((char)9).ToString();
    var sb = new StringBuilder();
    foreach (IntPtr d in dialogs) {
      string title = Text(d);
      var buttons = new List<KeyValuePair<IntPtr, string>>();
      EnumChildWindows(d, (c, l) => {
        if (Cls(c) == "Button" && IsWindowVisible(c)) buttons.Add(new KeyValuePair<IntPtr, string>(c, Text(c).Replace("&", "")));
        return true;
      }, IntPtr.Zero);
      string pressed = "";
      foreach (string rule in rules) {
        int cut = rule.IndexOf((char)9);
        if (cut < 0 || !string.Equals(rule.Substring(0, cut).Trim(), title, StringComparison.OrdinalIgnoreCase)) continue;
        string want = rule.Substring(cut + 1).Trim();
        foreach (var b in buttons) {
          if (!string.Equals(b.Value, want, StringComparison.OrdinalIgnoreCase)) continue;
          // BN_CLICKED is 0, so wParam is the control id alone.
          if (PostMessage(d, WM_COMMAND, (IntPtr)GetDlgCtrlID(b.Key), b.Key)) pressed = b.Value;
          break;
        }
        if (pressed.Length > 0) break;
      }
      sb.Append("D").Append(tab).Append(pressed).Append(tab).Append(title);
      foreach (var b in buttons) sb.Append(tab).Append(b.Value);
      sb.Append((char)10);
    }
    return sb.ToString();
  }
}
'@
$rules = @(([string]$env:LUNA_UNITY_DIALOG_PRESS).Split([char]10) | Where-Object { $_ })
[LunaUnityDialogs]::Scan([int[]]$pids, [string[]]$rules)
`;

const encoded = () => Buffer.from(SCRIPT, 'utf16le').toString('base64');

const clip = (v) => String(v == null ? '' : v).replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, MAX_TEXT); // eslint-disable-line no-control-regex
const errText = (err) => (err instanceof Error ? err.message : String(err));

/** The KNOWN_DIALOGS rules as the script reads them: `title<TAB>button` lines. */
const pressRules = () => KNOWN_DIALOGS.map((d) => `${d.title}\t${d.button}`).join('\n');

/**
 * Pure. The script's output as {editor, dialogs}.
 * @param {string} stdout
 * @returns {{editor:boolean, dialogs:{title:string, buttons:string[], pressed:string|null}[]}}
 */
function parseDialogScan(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  if (lines.some((l) => l.trim() === NO_EDITOR)) return { editor: false, dialogs: [] };
  const dialogs = lines
    .filter((l) => l.startsWith('D\t'))
    .slice(0, MAX_DIALOGS)
    .map((l) => {
      const [, pressed, title, ...buttons] = l.split('\t');
      return { title: clip(title), buttons: buttons.map(clip).filter(Boolean).slice(0, MAX_BUTTONS), pressed: clip(pressed) || null };
    });
  return { editor: true, dialogs };
}

/**
 * Pure. What a scan means for a stalled wait: `pressed` = log lines for the
 * dialogs answered, `note` = the dialogs left open (or a failed check), for
 * the timeout message; null when nothing blocks.
 * @param {{ok:boolean, reason?:string, editor?:boolean, dialogs?:object[]}|null} res
 * @returns {{pressed:string[], note:string|null}}
 */
function stallOutcome(res) {
  if (!res || typeof res !== 'object') return { pressed: [], note: null };
  if (res.ok !== true) return { pressed: [], note: `dialog check failed: ${clip(res.reason)}` };
  // Said, not silent: a -projectpath that does not match (an 8.3 or junction path) would hide the editor.
  if (res.editor === false) return { pressed: [], note: 'the dialog check found no Unity editor with this project open' };
  const dialogs = Array.isArray(res.dialogs) ? res.dialogs : [];
  const pressed = dialogs.filter((d) => d.pressed).map((d) => `pressed '${d.pressed}' on the editor dialog '${d.title}'`);
  const open = dialogs.filter((d) => !d.pressed).map((d) => `'${d.title}'${d.buttons.length ? ` [${d.buttons.join(' / ')}]` : ''}`);
  const note = open.length ? `the Unity editor shows a dialog LunaCore does not answer: ${open.join(', ')}` : null;
  return { pressed, note };
}

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\x00-\x1f\x7f]/;
const goodDir = (p) => typeof p === 'string' && path.isAbsolute(p) && p.length <= MAX_PATH_CHARS && !CONTROL_RE.test(p);
// A drive root as a worktree root would match every editor on the drive.
const goodRoot = (p) => goodDir(p) && path.resolve(p) !== path.parse(path.resolve(p)).root;

/**
 * Finds the dialogs of the Unity editors that have `unityProjectDir` open, or
 * any project under one of `deps.roots` (the repo's God Mode worktrees), and
 * presses the KNOWN_DIALOGS buttons (see the header).
 * @param {string|null} unityProjectDir absolute; null to check the roots only
 * @param {{exec?:Function, platform?:string, env?:object, roots?:string[]}} [deps] roots: absolute folders, at most MAX_ROOTS
 * @returns {Promise<{ok:true, editor:boolean, dialogs:{title:string, buttons:string[], pressed:string|null}[]}|{ok:false, reason:string}>} never rejects
 */
function answerEditorDialogs(unityProjectDir, deps = {}) {
  const platform = deps.platform || process.platform;
  if (platform !== 'win32') return Promise.resolve({ ok: false, reason: 'the dialog check needs Windows' });
  const roots = deps.roots === undefined ? [] : deps.roots;
  // One root per line in the environment: a newline inside a path would split it.
  if (!Array.isArray(roots) || roots.length > MAX_ROOTS || !roots.every(goodRoot)) {
    return Promise.resolve({ ok: false, reason: 'bad worktree folder' });
  }
  const rootsOnly = unityProjectDir === null && roots.length > 0;
  if (!rootsOnly && !goodDir(unityProjectDir)) return Promise.resolve({ ok: false, reason: 'no Unity project folder' });
  const run = deps.exec || execFile;
  const baseEnv = deps.env || process.env;
  // The system copy by full path: a bare name could resolve from the cwd first.
  const bin = path.join(baseEnv.SystemRoot || process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const args = ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded()];
  const env = { ...baseEnv, [PROJECT_ENV]: rootsOnly ? '' : unityProjectDir, [ROOTS_ENV]: roots.join('\n'), [PRESS_ENV]: pressRules() };
  return new Promise((resolve) => {
    try {
      run(bin, args, { windowsHide: true, timeout: SCAN_TIMEOUT_MS, env, maxBuffer: 256 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          const firstLine = String(stderr || '').split(/\r?\n/).find((l) => l.trim() && !l.startsWith('#< CLIXML'));
          let why = clip(firstLine || err.message);
          // maxBuffer also kills the child: say which limit ended it.
          if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') why = 'too much output';
          else if (err.killed) why = 'timed out';
          resolve({ ok: false, reason: why });
          return;
        }
        resolve({ ok: true, ...parseDialogScan(stdout) });
      });
    } catch (err) {
      resolve({ ok: false, reason: clip(errText(err)) });
    }
  });
}

module.exports = { KNOWN_DIALOGS, SCAN_TIMEOUT_MS, PROJECT_ENV, ROOTS_ENV, PRESS_ENV, MAX_ROOTS, answerEditorDialogs, parseDialogScan, stallOutcome };
