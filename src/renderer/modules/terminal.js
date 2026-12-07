// ============================================================================
// LunaCore - the `terminal` widget (A2f): the center panel
// ----------------------------------------------------------------------------
// One root, SEVEN owning modules - terminals.js (the xterm host), led.js (the
// working/waiting indicator), sessions.js (the tab bar), palette.js (the
// Ctrl+K chip), termcustom.js (the Ctrl+L chip), gitquick.js (the Ctrl+G
// chip) and update.js (the D5 update chip, hidden unless there is an update
// to act on). None of the seven may
// import each other in a way that would cycle back here, which is exactly why
// this composition lives in its own file instead of inside terminals.js:
// sessions.js, palette.js, termcustom.js and gitquick.js already import FROM
// terminals.js.
//
// UNLIKE every other widget, this one's mount() must only ever run ONCE. Its
// children are live xterm.Terminal instances wired to real PTY child
// processes (terminals.js's ensureTerm/termsBySession) - a remount would clone
// a brand-new EMPTY host from the template and orphan every running session's
// DOM from its buffer, which would look like every tab silently vanished while
// its process kept running headless. `remountable: false` tells host.js to
// refuse a remount instead of doing that; see docs/reference/ENGINEERING_NOTES.md §A2f.
// ============================================================================

'use strict';

import { defineWidget } from './registry.js';
import { mountTerminalHost } from './terminals.js';
import { mountLed } from './led.js';
import { mountTabs } from './sessions.js';
import { mountPaletteChip } from './palette.js';
import { mountTermcustomChip } from './termcustom.js';
import { mountGitquickChip } from './gitquick.js';
import { mountShortcutsChip } from './shortcutspanel.js';
import { mountLibrariesChip, mountAskChip } from './libraries.js';
import { mountHighlightsChip } from './highlights.js';
import { mountMissionChip } from './missionpanel.js';
import { mountLifeChip } from './lifepanel.js';
import { mountHubChip } from './hubicon.js';
import { mountPhoneChip } from './hostchatcontrols.js';
import { mountUpdateChip } from './update.js';
import { mountKeepAwakeChip } from './keepawake.js';

defineWidget({
  id: 'terminal',
  titleKey: '',
  template: 'w-terminal',
  remountable: false,
  mount(root) {
    mountTerminalHost(root);
    mountLed(root);
    mountTabs(root);
    mountPaletteChip(root);
    mountTermcustomChip(root);
    mountGitquickChip(root);
    mountShortcutsChip(root);
    mountLibrariesChip(root);
    mountAskChip(root);
    mountHubChip(root);
    mountPhoneChip(root);
    mountMissionChip(root);
    mountLifeChip(root);
    mountHighlightsChip(root);
    mountUpdateChip(root);
    mountKeepAwakeChip(root);
    // No cleanup: this widget is never meant to unmount (see header).
  },
});
