# LunaCore

**Visual GUI wrapper (dashboard) for the Claude Code CLI.**

LunaCore wraps the real `claude` CLI in an Electron window: a live terminal in the
center, clickable action buttons on the left, and a status monitor on the right.
It adds control and visibility **without spending a single extra token** — it never
injects prompts or touches the `claude` binary.

> **Current release: v0.44.0 — Let Opus decide, pair by QR code, half the CPU.**
> - Memory inbox: "Let Opus decide" approves, rejects and tidies everything
>   that waits. What it is not sure of stays with you, and every decision
>   can be undone for 14 days. Optional once a day, off by default
> - Pair a phone by scanning a QR code
> - Starting LunaCore twice shows the window that is already running
> - Less than half the CPU while Claude works, almost none for background
>   checks
> - A long transcript no longer freezes the window
> - Fix: An unreadable or locked file never counts as an empty one, so sync
>   cannot delete to-dos or settings because of it
> - Fix: No synced entry is skipped when two PCs save at the same moment,
>   and older gaps are filled in once a week
> - Fix: A full to-do list refuses card 201 instead of dropping one
> - Fix: God Mode and Luna's Work: no lost side of a conflict, no rollback
>   after a crashed playtest, Stop really stops, and no .env is committed by
>   mistake
> - Fix: File links open your editor on Windows
> - Fix: Bills with payday 29-31 count once; a new due day keeps the past
>   calendar events
> - Fix: A restarted tab notices the next approval prompt
> - Fix: The usage meter reads a Claude profile, once per refresh
> - Fix: Forms keep what you typed, hidden fields are hidden, Tab stays
>   inside a dialog
> - Fix: The Media Deck works in the installed app
> - Fix: An interview tab also goes on with whichever Claude account is free
>   first
> - Phone: the to-do page fits the screen
> - Phone: opens offline with your saved data
> - Phone: alerts come back by themselves after the phone lost them
> - Phone: Approve and Stop no longer wait behind a slow command
> - Phone: a chat can be resumed after the PC host restarted
> - Update all your PCs together: an older version can still sync wrong
>   deletions
> - macOS: closing the window now quits LunaCore, as on Windows (not tested
>   on a Mac)
>
> **v0.43.1 — Account switches keep the live conversation.**
> - Fix: wait out the limit and go on, without opening Rewind
> - Fix: notice when a moved tab did not come back
> - Fix: read transcripts over 512 MB instead of going blind
> - Fix: move a tab on the conversation it is on, not its launch id
> - Fix: Luna Work panel names a tool-down pause instead of a generic wait
> - Fix: gameplay cards that mention the playtest driver no longer count as
>   harness work
> - Fix: re-added project no longer vanishes across PCs
>
> **v0.43.0 — Codex CLI gets your Claude setup, macOS support and HUD-phone parity.**
> - mirror the applied Claude setup into Codex CLI, like agy
> - inbox cleanup on agy through the Gmail API
> - wire before-quit cleanup, macOS UI unsupported states, and darwin unit
>   tests
> - support macOS remote host chat, setup, repos, and snapshots
> - add macOS implementations and explicit unsupported states for system
>   widget backends
> - port session watchers, usage parsers, and hooks to macOS paths
> - support macOS login PATH, POSIX launchers, Cmd shortcuts, and
>   platform-aware UI
> - phone session chip + panel instead of the always-on strip
> - add centralized OS abstraction and migrate core process/port/shell/path
>   modules
> - add unsigned macOS dmg/zip target and icon.icns
> - resume now - skip a retry wait from the HUD
> - everything the phone can do, the HUD can do too (PC first)
> - answer decisions and send run feedback from the HUD
> - wake God Mode and Luna's Work when a Claude account has room again
> - give Luna's Work roles on agy the same MCP tools as Claude
> - add addTags/removeTags to luna_todo_update
> - ask Mati after a failed rollback or a harness loop
> - add luna-mail CLI to send email from the owner's Gmail
> - Fix: Codex usage never shows a reset window or an expired login as
>   current
> - Fix: grey the 5h row when the weekly hits its reserve cap
> - Fix: detach voiceDuck before narration stop on quit and guard in-flight
>   volume ducking
> - Fix: retry an empty Unity Pipeline reply during a domain reload
> - Fix: skip npm ci where a lockfile has no package.json
> - Fix: one refused unit no longer blocks the whole PC push
> - Fix: compare a named file's top folder by exact case
> - Fix: dark reject-reason and project pickers in the memory window
> - Fix: fail an inbox preview without buckets; offer agy model variants
> - Fix: fail over on the CLI's grace-allowance limit notice
> - Fix: run connector jobs on the stored login, not the failover token
> - Fix: await darwin killTree on host shutdown and tighten path/shell
>   guards
> - Fix: harden path boundary checks and symmetric realpath matching on
>   macOS
> - Fix: avoid literal home path in provider hint and keep Shift guard
>   inline in paste chord
> - Fix: handle Windows paths and macOS tmpdir/eol in cross-platform tests
> - Fix: bind workers whose conversation has no recorded workspace
> - Fix: resolve the protected config dir before the attachment guard
> - Fix: carry LunaCore's design/ appends over the checkout fast-forward
> - Fix: answer the "modified externally" dialog in God Mode worktree
>   editors
> - Fix: convert the pool summary modules so the phone app starts again
> - Fix: pass the driver's own number fields on key, button and axis steps
> - Fix: answer the Unity editor's "modified externally" dialog when a wait
>   stalls
> - Fix: set aside scenes the Unity editor re-saved so the checkout can
>   fast-forward
> - Fix: pre-approve a role's MCP tools so headless agy can use them
> - Fix: load the tab profiles before a saved run resumes at boot
> - Fix: re-check a 401-rejected token by itself instead of waiting for a
>   click
> - Fix: a playtest that played nothing is inconclusive, not a 0
> - Fix: wait for MCP connectors on non-lean Claude jobs
> - Fix: stop the continue loop on a rejected account token (401)
> - Fix: end a Claude limit wait once an account is free again
> - Fix: a rollback that throws asks Mati like a failed one
> - Fix: harden the Unity editor guard after review
> - Fix: keep builders off the main Unity editor, verify editor code in
>   worktree editors
> - Fix: confirm a step format mismatch with a no-op probe before falling
>   back
> - Fix: confirm a built card from a journey only on a plain pass line
> - Fix: validated game step types, dialect fallback, stop play mode before
>   scene open
> - Fix: playtest the current milestone first and check every built card
> - Fix: close the parked-build races from review
> - Fix: clean up the tree-restore worktree directly and keep both failure
>   causes
> - Fix: fail over builders limited on their first turn
> - Fix: restore the checkpoint tree when the rollback revert conflicts
> - Fix: list the agy Argon row only when agy reports it
> - Fix: fast-forward past the editor's own untracked .meta
> - Fix: run Claude builds on a real Claude profile, never the active tab's
>
> **v0.42.0 — Revert the guilty merge on a post-merge compile error.**
> - revert the guilty merge on a post-merge compile error
> - two-pass loudness, absolute ffmpeg, audioPost in tool schemas
> - Fix: a profile's own Unity check stays red when its output shows a real
>   failure
> - Fix: PlaytestDriver card without prose verify, exact telemetry keys
> - Fix: keep the missing-script warning cap at five
> - Fix: Unity builds keep no verify and never fall back to npm test
> - Fix: whole dirty reason in Release now, redacted paths, renames
> - Fix: name dirty paths and ignore stat-only changes
> - Fix: stop Unity packages going red at integration for want of an editor
> - Fix: harden the audio post-process after review
> - Fix: harden Blender staging placement after review
> - Fix: keep the untouched .blend on a repeated toon pass and stage Blender
>   writes
> - Fix: give asset-prep packages the asset tool kit
>
> **v0.41.0 — Unity editor parking and run-end cleanup.**
> - park the Unity editor around merges and rollbacks, close editors on
>   worktrees before removal
> - clean up a run's worktrees and merged branches at run end
> - recompile the Unity editor before a playtest, window its console,
>   per-command driver fallback
> - built-in Pipeline commands when the game has no PlaytestDriver
> - environment-broken playtests are inconclusive, never scored or rolled back
> - per-project reference image limit with a skipped-file warning
> - Fix: roll back only commits still applied, no Reapply chains
> - Fix: forbid worker live writes into another project's Unity editor
> - Fix: codemaps refresh names its real cause and masks secrets
> - Fix: Higgsfield model ids, CLI-priced credits and multi_image_to_3d
>   references
> - Fix: price casts by their primary; keep judge verdicts past the log cap
> - Fix: cull back faces in the Blender turntable
> - Fix: clear the shell input line before writing a tab's start command
> - Fix: load agyFamilies as .mjs to stop MODULE_TYPELESS_PACKAGE_JSON
> - Fix: take Meshy out of the Unity default kit (opt-in)
>
> **v0.40.0 — AmbientCG/Smithsonian previews and library sound durations.**
> - Higgsfield 3D path via Blender, reference images, from provenance
> - Higgsfield cost guard reads judge verdicts from the run record
> - judge accepts Blender turntable sheets in design/asset-renders/
> - catalog kinds as ASSETS.md types, catalog credits for the estimate
> - ambientCG/Smithsonian previews and library sound durations
> - book agy worker tabs' real token counts for God Mode
> - Fix: harden the Higgsfield reference upload and bind from= provenance to
>   the bytes
> - Fix: expose the judge reader on the controller; lean Critic call
> - Fix: cache the catalog credits only after a read that found them
> - Fix: run the casting call lean so it fits its budget
> - Fix: structural paid-Higgsfield rule and fallback promotion
> - Fix: build throwaway git indexes in a private temp folder
> - Fix: refuse over-limit card fields and undo cuts made by stale builds
> - Fix: safe model keys and kept totals for let-go subagents
> - Fix: no double-counted agy tokens on catch-up; refuse dangling links in
>   files:diff
> - Fix: resolve symlinks before files:diff reads a path
>
> **v0.39.0 — Add asset source catalog.**
> - luna_asset_blender from= runs a Higgsfield result through Blender
> - luna_asset_judge ranks asset candidates; Higgsfield cost guard
> - Director casting picks the source and model of auto asset rows
> - add asset source catalog
> - translatable display names for agy families in the pick menus
> - Fix: harden luna_asset_blender from= after review
> - Fix: harden the asset judge after review
> - Fix: harden asset casting after review
> - Fix: keep the asset catalog loader throw-free on a BOM, null opts or a
>   throwing logger
> - Fix: only a fresh, unrounded 100% quota reading counts as out
> - Fix: translate agy family names in the worker badge; stub i18n in the
>   pool-effort test
>
> **v0.38.0 — Luna memory audit quality-gate report.**
> - luna memory audit quality-gate report
> - weekly Sleep Pass consolidation with clustering and architecture-map
>   refresh
> - use boost, conflict/dispute penalties, LLM merge draft and inline usage
>   evidence
> - sync review signals (rejections, disputes, reads) across PCs
> - opt-in memoryAutoRecall switch and the tab's UserPromptSubmit hook
> - per-prompt auto-recall and the intake POST /recall endpoint
> - vector-assisted God Mode brief memory and brief-outcome tracking
> - semantic dedup by Qwen3 embeddings and a Rejected-Embedding Shield
> - Hooks station, tool error pulses and the Skill tool on the Live Work Map
> - local-only repo doc chunks in memory_search
> - memory search, reject reason chips and inbox swipe gestures
> - phone memory.search, originSessionId and rejection reasons
> - origin-session drawer with Interrogate, and Export all backup
> - 5-axis rubric capture scoring and memory expiry
> - capture Antigravity (agy) sessions for candidates and where-we-stopped
> - Fix: narrow the Sleep Pass's tools and skip work already waiting in the
>   inbox
> - Fix: review fixes for penalties, merge draft scrubbing and the draft
>   flow
> - Fix: keep cross-PC settles, bound peer clocks, heal a broken signals
>   file
> - Fix: count brief outcomes only for briefs a worker got and runs that
>   landed
> - Fix: harden auto-recall after the security review
> - Fix: harden the rejected-embedding shield after review
> - Fix: doc chunk review fixes (slice keys, read failures, root reuse)
> - Fix: harden origin snippet, export copy and the origin drawer
> - Fix: pair expires_when with days in the prompt; keep a cut expires_when
>   well formed
> - Fix: harden agy capture after review
>
> **v0.37.0 — God Mode Live Web and a livelier Sessions map.**
> - Canvas 2D God Mode Live Web in God Mode and the #orchestra board
> - Sessions map bursts, ripples, afterglow, satellites, switcher, ticker and
>   inspector
> - agy Orchestrator telemetry: subagents, MCP calls, safe details, session
>   processes and ports
>
> **v0.36.0 — Asset manifest cost estimate with a spend gate.**
> - asset manifest cost estimate with a spend gate
> - run asset-prep cards in parallel; scene-worker only wires scenes
> - opt-in ffmpeg trim, -14 LUFS and BPM post-process for game audio
> - burst capture stitched into a labeled contact-sheet PNG
> - Blender toon pass, poly budget and Critic turntable sheet
> - combatFeelLog frame-timing summary for the Playtester and Critic
> - animation_frame_sync - AttackStep frame validator and event baker
> - fan-out luna_asset_search across all libraries
> - per-package model and effort on Approve
> - launch God Mode with a model pool
> - weak-model guard on the easiest agy tier
> - per-kind parallel caps in mixed pool runs
> - pool escalation ladder and Opus emergency
> - effort select per ticked model in the Workers pool
> - per-model effort and usage % in the pool planner
> - show the Workers pool on the God Mode plan
> - Fix: BlenderKit signed two-step download, glTF/EXR picks, query filters,
>   royalty-free license
> - Fix: spend gate records approved / not-queued outcomes after review
> - Fix: tighten asset-prep routing after review
> - Fix: harden the ffmpeg audio post-process
> - Fix: harden the Blender toon pass and turntable scoring
> - Fix: burst review fixes - one decoded frame at a time, time budget, no
>   upscale
> - Fix: report how many source "all" results were cut
> - Fix: combatFeelLog review fixes - read timeout, non-array log dropped
> - Fix: route the graph and Lighthouse hooks through the gated runner
> - Fix: animation_frame_sync review fixes
> - Fix: gate headless steps on a reached account reserve
> - Fix: tighten the phone's pool launch
> - Fix: a "Per plan" Approve pick keeps the package's own effort
> - Fix: keep a run's Emergency Opus effort across a restart
> - Fix: track partial pauses per backend
> - Fix: harden pairing against request floods and junk rows
> - Fix: Sunday review after a manual run, retries, cooldown on paid calls
>
> **v0.35.0 — God Mode plans with agy, Neon, and steadier worktrees.**
> - add verification semaphore and warm worktree pool
> - tick a whole tag batch in the to-do picker
> - use the saved agy planner model in Plan only
> - run the handback scan in finalize, before the run report
> - verify GitHub release, delete merged remote luna/* branches, fix release
>   titles
> - add opt-in handback To-do scanner and Memory sidebar panel
> - bring non-Opus God Mode workers to full todo-tick and self-heal parity
> - add Neon (Argon's replacement) everywhere Argon is
> - plan with agy's own models (Opus / Argon / Hydrogen)
> - Fix: cap worktrees.runGit and split the git pool into fast/slow lanes
> - Fix: run headless agy calls without --print, prompt on stdin
> - Fix: count agy edit_file diffs and preserve git stats after reads
> - Fix: a reached reserve cap stops running work like a real limit
> - Fix: give git worktree add its own 5 min checkout limit
>
> **v0.34.0 — Workers multi-select = the run's model pool.**
> - Workers multi-select = the run's model pool
> - Antigravity limits as Opus / Gemini / Argon rows, read from agy /usage
> - show LunaCore's background calls as their own project
> - add live Antigravity model choices across all roles
> - show app version in the PTY status line
> - add Smithsonian 3D, BlenderKit, Lots of Sounds, ComfyUI audio/3D, and
>   Ctrl+L guide
> - Fix: end the weekly brief's weekend at Monday 09:00
> - Fix: show the whole number in the reserve-cap inputs
> - Fix: count removed God Mode worktrees for their repo
> - Fix: re-render Briefs card on language change
>
> **v0.33.0 — Ctrl+L Report models pickers for the weekly review and daily.**
> - Ctrl+L Report models pickers for the weekly review and daily brief
> - weekly review and brief can run on any agy model, stored as {provider,
>   model}
> - open the charted God Mode run report, with icon pills and folding
>   problems
> - stat tiles, bars, chips and folding sections in the hub briefs and run
>   summary
> - God Mode workers can run on a specific agy (Antigravity) model
> - Claude accounts - click to switch in Usage panel, per-account usage
>   reserve
> - usage panel - agy bars match Claude's, Argon weekly meter, dim spent
>   limits
> - Fix: release cut refuses a dist script the output override cannot reach
> - Fix: draw the report fold marker as a glyph instead of a border triangle
> - Fix: drop the side-stripe accent on stat tiles and report cards
> - Fix: git timeouts that cut real-repository memory checks short under
>   load
> - Fix: cap HUD git processes and make pollers single-flight
> - Fix: one shared helper unlinks node_modules links before every worktree
>   removal
> - Fix: gate memory auto-accept on the usefulness score
> - Fix: manual Retry on a still-open stalled tab reopens it with a fresh
>   token
> - Fix: GM briefs tell workers to commit early and keep npm test in the
>   foreground
> - Fix: deliver worker briefs inside the worker cwd, drop the brief
>   --add-dir
>
> **v0.32.0 — google (agy) usage limits and per-tab-kind usage visibility.**
> - Google (agy) usage limits and per-tab-kind usage visibility
> - active files and context window for Antigravity (agy) tabs
> - Antigravity (agy) as a role, fallback and second-opinion CLI
> - agy runs review and resolve merge conflicts on agy
> - Antigravity (agy) in the picker, Approve, Plan only and badges
> - Antigravity (agy) as planner and Workers choice in main
> - mirror the active Claude setup profile into Antigravity (agy)
> - run Antigravity (agy) tabs as a first-class CLI
> - finished-run summary with "Plan another God Mode run"
> - Fix: agy watcher never leaves a tool lit or a tab without telemetry
> - Fix: harden the agy transcript watcher after review
> - Fix: refuse off-list Workers at Approve; Plan only splits on agy
> - Fix: harden agy launch flags and the agy intake config entry
> - Fix: release cut survives a locked app.asar, walkers skip dist/,
>   whole-word title
> - Fix: stack clipboard history vertically again
>
> **v0.31.0 — God Mode run capture reports the memories a run made obsolete.**
> - God Mode run capture reports the memories a run made obsolete
> - 'changed' review flag when files a memory names have newer commits
> - "Check if still true" - Sonnet checks a memory against the code
> - per-run "Sessions may file new to-dos" option, brief and report
> - worker-scoped to-do channel for God Mode sessions
> - turn a fixable memory into a To-do card, then remove it
> - Fix: a failed git log says what git said, never the command line
> - Fix: review findings on "Check if still true"
> - Fix: keep a graveyard copy of every memory moved to a to-do
> - Fix: harden the follow-up channel after review
>
> **v0.30.0 — Antigravity provider, plus everything from v0.29.0.**
> - Antigravity (`agy`) replaces the retired Gemini CLI template: native tab,
>   Google account sign-in kept in Windows Credential Manager, no key needed
> - "Use my Luna setup" is offered only for CLIs with an overlay layout
>   (codex, gemini), so it is hidden for Antigravity
> - v0.29.0 was tagged but its installer build failed, so this is the first
>   published build with the v0.29.0 changes listed below
>
> **v0.29.0 — free licensed asset sourcing with a license ledger.**
> - free licensed asset sourcing with a license ledger
> - asset worker tools for Blender, ComfyUI and Higgsfield
> - asset pipeline executor and ComfyUI client
> - merge suggestions for near-duplicates and a per-memory History view
> - per-project tool kit with spend caps and git guardrails
> - score thresholds - graveyard under 50, opt-in auto-save from 90
> - graveyard for dropped candidates and a weekly digest in the hub
> - official Unity Pipeline as the default unity transport
> - final score per memory and memory health per project
> - repeat-failure detector across God Mode runs and `memory notes` command
> - talk to the official Unity MCP (Unity Pipeline) over HTTP
> - A/B parallel builds, self-healing workers, predictive context routing
> - usefulness scan, conflict resolver, decay to archive, memory in God Mode
>   briefs
> - Fix: harden the asset pipeline after review
> - Fix: harden the tool kit after review
> - Fix: review fixes for merge and History
> - Fix: score auto-save needs the type's offered bar; no re-enable while
>   failing
> - Fix: do not hold back a memory over a harmless carried field
> - Fix: scan carried fields with their name for secrets
> - Fix: review fixes for the repeat-failure detector and `memory notes`
> - Fix: review fixes for the Unity Pipeline start and client
> - Fix: keep the usefulness of folded inbox duplicates
> - Fix: carry unknown frontmatter fields through memory records
> - Fix: review fixes for A/B builds, self-heal and the context guard
> - Fix: review fixes for scan, decay, briefs and the memory window
> - Fix: end every drag gesture cleanly so bars cannot stay unclickable
> - Fix: raise to-do and plan-run request caps to 20000 characters
> - Fix: cut the release only once the whole run finished
>
> **v0.28.1 — fix(lunaswork): official Unity Pipeline transport.**
> - Pipeline HTTP client for the official Unity MCP (`com.unity.pipeline`):
>   reads `Library/Pipeline/.unity-pipeline-port` and talks to the editor on
>   127.0.0.1
> - Adapter and playtest bridge map play mode, scene, console, screenshot and
>   PlaytestDriver commands onto Pipeline commands
> - Pipeline is the default Unity transport in a Luna's Work profile; MCP for
>   Unity stays as a legacy transport, used only when a URL is set
> - PlaytestDriver card rewritten for Pipeline commands
>
> **v0.28.0 — Live map and smarter memory.**
> - Live map (Ctrl+Shift+G): the God Mode package graph, a Sessions work map
>   for the active tab, and a Luna's Work tab with the iteration loop
> - Memory search ranks by meaning with a local embedding model, falling
>   back to keywords when no model answers
> - memory_propose MCP tool for "remember this" mid-session, a "where we
>   stopped" note per project, and capture of a finished God Mode run
> - Memory window: keyboard review, opt-in auto-accept per memory type,
>   usefulness scores, memory station evidence and usage counts
> - Phone: a Memory page to approve or reject the PC's memory inbox
> - God Mode: worker model select on the Approve screen and the phone,
>   resume a run after a PC shutdown + Pause for shutdown
> - Diff window: maximize and drag-resize
> - Fix: the fallback proxy re-probes every model that is back, not just the
>   first
> - Fix: the Skills widget lists only skills the active Claude setup loads
> - Fix: planner spend caps sit above the headless startup cost
>
> **v0.27.0 — claude setup switcher widget (claude-code-setup profiles).**
> - Claude setup switcher widget (claude-code-setup profiles)
> - memory review fixes - hide unreviewed snippets, Make global in the
>   inbox, outside-content note
> - Luna Core Memory phase 5 - the review list, memory_verify and the
>   capture log
> - Luna Core Memory phase 4 - capture from finished sessions and the
>   approval inbox
> - Luna Core Memory phase 3 - project card in every claude tab
> - Luna Core Memory phase 2 - memory_search and memory_get on the lunacore
>   MCP server
> - Luna Core Memory phase 1 - synced markdown memory with keyword search
> - crash resume, editor auto-save, Fable, planner model, LW fixes
> - Fix: secret scanner masks Stripe, JWT, Bearer, Slack, Google, npm tokens
>   and URL passwords
> - Fix: pick up switched or re-logged Claude accounts without a restart
> - Fix: memory sees a project whose origin remote was added after the tab
>   opened
>
> **v0.26.0 — Free God Mode v2.**
> - **Free God Mode v2:** a *Workers* selector (Claude only / Plan with free
>   models in mind / Free only), *Plan only* runs that write Markdown plans
>   with free models, *Approve plan* -> to-dos -> build from the plan, and a
>   Claude review gate for packages a free model built (see
>   [God Mode v2](#god-mode-v2--parallel-workers-in-worktrees)).
> - **Self-healing node_modules:** a package worktree whose dependencies are
>   broken or locked is repaired without you, and a run held for it resumes
>   on its own (see [Dependencies per package](#dependencies-per-package)).
> - **Readable mail and report HTML:** run, Luna's Work and weekly-review
>   emails carry a readable HTML version of their text, and the standalone
>   HTML reports got a clearer layout.
> - **Luna's Work:** a *Run Playtester pass* button (one explore pass without
>   a run), and the Playtester can open downloaded PDFs.
>
> **v0.25.0 — phone God Mode start, plan review/launch and live run controls.**
> - phone God Mode start, plan review/launch and live run controls
> - signed godmode.* phone commands in HUD host mode
> - sync hub settings and seen marks across PCs, fold the '!' inbox into the
>   hub
> - plan-run core - topics, package graph, task sizing, finish guard
> - choose the God Mode planner effort per plan in the to-do picker
> - Fix: media mute toggle silently did nothing on the slow laptop
>
> **v0.24.0 — chat from your phone.**
> - **Phone host chat:** a Messenger-style chat page for live Claude Code
>   sessions on the phone, with typing dots and swipe-to-end; the phone menu
>   lists only running sessions and no longer cuts off Logout.
> - **Claude accounts:** a compact usage-limits tile showing every account,
>   and usage logins renew with a real OAuth refresh instead of
>   `claude auth status`.
> - **Luna's Work:** the Electron and Unity tester adapters can now be picked
>   in the project profile; the app's own run folders are no longer packed
>   into the installer.
> - **Fixes:** editable bill amounts and news refresh in Life on the phone,
>   God Mode text and run card headers no longer squeezed.
>
> **v0.23.0 — one hub, every run.**
> - **Notification hub:** a face chip with a live "needs you" badge
>   (Ctrl+Shift+H) opens a drawer with Needs you / Briefs / Recent, including
>   runs from your other PCs, done marks synced between them and one OS toast
>   per new item.
> - **Every God Mode run on one board:** a project switcher on the board, the
>   phone shows every live run, and toasts name the repo. When every Claude
>   account is limited, all runs pause until the earliest reset under one
>   shared sleep / shutdown flow.
> - **After the merge:** the local base checkout is fast-forwarded (plus
>   `npm ci` when the lockfile changed), the integration worktree and merged
>   branches are cleaned up, and a release can be cut automatically or with
>   "Release now". A run email waits for Gmail and can be resent.
> - **Supabase actions applied for you:** a run's migrations and edge
>   functions can be applied after the merge (off / ask / automatic); risky
>   SQL always asks first.
> - **Smarter merges:** a package that goes red after its merge gets one
>   fix-up worker, skipped packages get a second merge pass, and the report
>   says why a package was left out.
> - **Life sync and host hardening:** check-in, habits, weekly goals and score
>   settings sync between PCs; host-mode leftovers from the security review
>   are fixed.
> - **Luna's Work:** Electron and Unity tester adapters and a game-asset
>   pipeline; terminal output that arrives before the tab mounts is no
>   longer lost.
>
> **v0.22.0 — God Mode that survives the night.**
> - **Sleep-proof finishing:** PC sleep no longer counts as worker time, so a
>   laptop that slept mid-run does not time its packages out; the finish step
>   has a watchdog that kills a hung merge and frees the board.
> - **Board controls:** Retry says why it was refused, a long finish can be
>   aborted, and on battery new packages wait for the charger.
> - **Safer finish pipeline:** package verifies share one serial queue, a
>   rejected push is handled in full and pushes are scanned for secrets.
> - **Dependencies per worktree:** each package installs its own
>   node_modules; a missing install pauses the run instead of failing tests.
> - **Self-healing:** known environment stalls are fixed automatically, with
>   one question when a fix needs you.
> - **Usage for every account:** the gauge shows 5 h and weekly limits for
>   each stored Claude login.
> - **Reports and worktrees:** stall history and honest "not a repo"
>   diagnosis in the run report; safe worktree removal with truthful git
>   errors and leftover cleanup; test-suite flakes under load fixed.
>
> **v0.21.0 — one God Mode run per project.**
> - **God Mode per project:** each project keeps its own run, stored in its
>   own file and restored after a restart; two projects can run at once, and
>   the same repo is refused in a second project. Ctrl+Shift+K stops every
>   run. The old single-run file is migrated on first start.
> - **Account failover fix:** tabs LunaCore put on a stored account now
>   switch to the next account on a usage limit instead of showing the
>   limit clock.
> - **God Mode fixes:** a git timeout under load no longer reads as "not a
>   git repository"; the Impeccable hook cache is no longer tracked, so it
>   stops dirtying every package, faking file overlaps and breaking the
>   merge into the base branch.
>
> **v0.20.0 — two accounts, one God Mode.**
> - **Account failover:** store several Claude logins; when one hits its 5 h
>   or weekly limit, tabs, God Mode planning and Luna's Work switch to the
>   other account instead of waiting.
> - **God Mode v2 only:** the old v1 to-do runner is gone; every v2 worker now
>   holds the overnight guard (keep-awake + LM Studio watchdog). The kill
>   switch leads the Ctrl+/ overlay, and a compact green/red keep-awake chip
>   sits in the terminal bar.
> - **Codex/Gemini tabs:** carry the project's approved `.mcp.json` servers,
>   with secrets read by variable name, never written to files.
> - **Host mode:** toggle it in the running HUD.
> - **To-do:** a view-only sort, auto-growing edit fields, and a
>   `luna_todo_done` MCP tool so Luna can tick cards on request.
> - **Polish:** synthesized cues for the four silent UI sounds; a privacy
>   policy page for the Google OAuth consent screen.
> - **Fixes:** the usage meter's "updated Xs ago" stays fresh; the files
>   scope chip no longer stretches the panel header.
>
> **v0.19.0 — Luna's Work goes from build to launch.**
> - **Staging:** a staging environment with a production guard and data
>   backup/restore; load tests run on staging at the "complete" gate and
>   before SHIP.
> - **At SHIP:** error tracking with a secret-safe DSN (asked through the
>   decision queue, never committed), launch assets, a milestone demo video,
>   SHIP docs and a return pack.
> - **Client feedback:** a feedback widget on staging builds, and (opt-in)
>   replies to Luna's Work emails become feedback cards.
> - **Project queue:** the next queued project starts after SHIP.
> - **Research + design:** "like X" references fill `design/references/`;
>   design variants, clickable-mockup-first, a design match score, seed data
>   and a GDPR legal pack.
> - **Quality:** specialist reviews, second opinions, playtester personas with
>   a browser/device matrix, pl/en completeness and Lighthouse budgets, plus a
>   fresh code graph after every merge.
> - **Visibility:** a live HUD dashboard with per-role token accounting, a
>   phone run snapshot with time-to-SHIP, and "Ask Luna" about the run from
>   the HUD or the phone.
> - **Fixes:** `--luna-probe` no longer resumes runs or starts scheduled jobs;
>   browser servers are origin-locked.
>
> **v0.18.2 — Luna's Work runs the whole loop.**
> - **Luna's Work:** an outer loop controller drives Director -> build ->
>   Playtester -> Critic until SHIP, PLATEAU, RED or STOP, survives restarts
>   and waits out usage limits. Each build is one God Mode run in merge mode.
> - **HUD panel:** Start / Stop / Steer, per-run model overrides, live status,
>   score sparklines per milestone and a link to the run's evidence.
> - **Decision queue:** risky changes (new dependencies, migrations, deleted
>   features, design rewrites) ask first without blocking the run, with safe
>   defaults after the deadline; answer from the HUD or the phone.
> - **Checkpoints:** every green iteration is tagged; a regression is undone
>   with a revert-only rollback (never a force-push) and becomes a bug card.
>   A run report and one email arrive at the end of each run.
> - **Iteration 0 + card rules:** empty repos get a stack scaffold first; stuck
>   cards, scope guard and flaky-test quarantine keep the loop honest.
> - **Mid-run feedback and "Hand me the wheel":** steer a running loop, or
>   pause after an iteration, work by hand and hand it back to the Critic.
> - **God Mode:** the planner gets 15 min instead of 8.
>
> **v0.18.1 — Luna's Work preview, a to-do picker and duo-tone themes.**
> - **Luna's Work (preview):** a button next to God Mode opens its own Settings
>   pane with role models, project profiles and a design pack. Behind it sit a
>   Director that picks the next cards, a headless Playtester that scores a web
>   app with screenshot evidence and screen diffs, and a Critic that turns
>   findings into to-do cards and gates shipping on evidence-backed scores.
> - **God Mode:** a to-do picker before planning (only ticked cards reach the
>   planner, with dependency warnings), and run reports get a "What went wrong"
>   section explaining every failure with evidence and a fix.
> - **To-dos:** tags on cards (run tag + Steer toggle) in the HUD and on the
>   phone; `luna_todo_list` can filter by tag.
> - **Themes:** Matrix, Amber CRT, Tokyo Night, Crimson, Magma, Acid and Sakura
>   reworked as duo-tone themes, plus a new `--bar-sheen` token.
> - **Inbox:** shows "Gmail not connected" with a shortcut to Report emails.
>
> **v0.18.0 — Setup Center, themes and a God Mode that finishes on its own.**
> - **Setup:** a Setup Center in Ctrl+L > General shows what is connected and
>   what is missing, with own-Supabase onboarding, and a Getting started guide
>   opens on first launch. Life, Mission Control and God Mode can be hidden.
> - **Themes:** reworked theme set with per-theme bar colours and an effects
>   strength slider.
> - **Attention inbox:** one chip for everything waiting on you, a God Mode run
>   summary window, a Brief overlay and a Health tab.
> - **God Mode:** worker effort levels (medium to max); a second end-of-run
>   pass no longer fails on a leftover integration branch, transient merge
>   failures retry once, git errors show the real reason, and the board says
>   when the run email could not go out because Gmail is not connected.
> - **Providers:** configurable FreeLLMAPI gateway port with a status row;
>   claude-code-router tabs no longer hit LM Studio's HTTP 400.
> - **Cloud and security:** forget a retired PC, collision-free machine keys,
>   secrets scrubbed from cloud rows, chat repos confined to the repos root, a
>   full Content-Security-Policy for the phone app, and js-yaml bumped for
>   GHSA-2883-xcg3-v3hh.
>
> **v0.17.1 — Reports, status lights and a roomier Settings.**
> - **Settings:** Ctrl+L opens a large grouped dialog with search across every
>   category, and shows the app version.
> - **Reports:** standalone HTML run and weekly reports with inline SVG charts;
>   the God Mode email now attaches the run report.
> - **God Mode:** failure details, cleanup of branches from failed launches,
>   live run options, sleep at the usage limit with a wake task and an optional
>   shutdown after the run.
> - **Tabs and phone:** a status light on every terminal tab, mirrored live on
>   the phone together with the running God Mode view.
> - **Panels and usage:** folded widgets collapse into the icon rail, and the
>   usage gauge shows only the active tab's provider limits.
>
> **v0.17.0 — Phone, host and a sturdier God Mode.**
> - **Phone:** an iPhone PWA with GitHub login, to-dos, budget, Today, Mission,
>   Body, Google calendar and mail, an offline write queue and realtime updates.
> - **Host:** a headless Luna host you pair with a passkey. From the phone you
>   get a live Claude chat, signed host actions and push notifications.
> - **God Mode:** an auto-retry ladder, self-healing dependency merges and
>   skipping bad packages instead of stopping. It also waits for the Claude
>   limit reset, then ends with a self-check and a morning report.
> - **Providers:** native Codex and Gemini CLI tabs ("Use my Luna setup"), plus
>   free-model fallback chains. Usage limits now cover Codex, GLM, Kimi, Gemini
>   and more.
> - **Life:** daily check-in, habits, weekly goals and review, a Gmail nightly
>   summary and bill calendar events.
> - **Tabs:** drag-to-reorder session tabs.
>
> **v0.16.2 — Cloud sync, part 3.** The cloud is now the only
> way PCs share data: the old Syncthing / SyncTrayzor shared folder is gone, and
> so are the "Share with other PCs…" buttons in the Mission Control ledger
> (Ctrl+Shift+M). Budget, to-dos and the Claude ledger keep syncing as before.
>
> **v0.16.1 — Cloud sync, part 2.1.** Every PC now *reads* what
> the others share: "Ready reports" in News lists the other PCs' last briefings
> ("Report from <PC>"), and the Body tab shows YAZIO data from a PC that is logged
> in when this one is not (YAZIO is now a cloud snapshot too, numbers only).
>
> **v0.16.0 — Cloud sync, part 2.** The cloud now also carries
> the project list, prompts, libraries, rates, Mission Control mail rules, news
> sources/topics and project classes/pins (cheatsheets deliberately stay local),
> plus per-PC snapshots of the Claude ledger (combined weekly limit across PCs)
> and the last news briefing. Same opt-in: no `cloud.local.json`, no cloud.
>
> **v0.15.0 — Life + cloud sync.** A **Ctrl+Shift+N** Life
> dashboard (budget with buckets, bills, savings goals, charts, a Year tab, and
> a YAZIO Body tab), and optional cloud sync of the budget and to-dos between
> PCs over your own Supabase project with GitHub login. No `cloud.local.json`
> means no cloud: everything stays local. Plan and status:
> [`docs/done_docs/DONE_CLOUD_SYNC_PLAN.md`](docs/done_docs/DONE_CLOUD_SYNC_PLAN.md).
>
> **v0.14.0 — Mission Control.** A **Ctrl+Shift+M** dashboard
> for the rest of your day: Gmail cleanup (dry run, then confirm), Google
> Calendar read through the API (week list + month grid, every calendar you
> ticked) with natural-language quick add, GitHub + Claude-budget telemetry
> with pace flags, and News — sources and topics fetched by a vendored
> [Agent-Reach](https://github.com/Panniantong/Agent-Reach) and summarised by
> Haiku. See [Mission Control](#mission-control-ctrlshiftm) and what is next in
> [`docs/done_docs/DONE_MISSION_CONTROL_ROADMAP.md`](docs/done_docs/DONE_MISSION_CONTROL_ROADMAP.md).
>
> Also in v0.14.0: **God Mode v2** — a headless planner splits a project's
> To-Do list into work packages, each runs in its own tab and git worktree,
> LunaCore verifies and pushes every branch, and a run ends as PRs (or a
> verified merge) plus a morning report. See
> [God Mode v2](#god-mode-v2--parallel-workers-in-worktrees). Its first full
> live run is still owed (see [`FUTURE_PLAN.md`](FUTURE_PLAN.md)).

**What's in the box:**

- **Terminal** — real `claude` in a PTY, multi-session tabs (**Ctrl+T / Ctrl+W**,
  **Alt+← / Alt+→**, **Alt+1..9** per project), clickable `file:line` links,
  a working/waiting LED, a command palette (**Ctrl+K**).
- **Observe** — context-window bar with a burn-rate sparkline, a usage-limits
  gauge (5-hour + weekly), a Skill Tracker that shows how long each tool ran,
  an Active-Files Edit Heatmap with per-file context weight and a diff viewer,
  MCP server health, a Git station, a Session Timeline, localhost ports, and
  CPU / RAM / GPU telemetry.
- **Act** — action cheat-sheets, a skill cheat-sheet, a multi-line prompt
  library, a scratchpad, a **Ctrl+G** git quick-menu, armed auto-compact,
  Auto-proceed connection-drop recovery, a per-project To-Do pin-board and
  **God Mode**, which works through that list unattended — in v2 as parallel
  workers in git worktrees, each tab a separate package, finished as PRs.
- **Providers** — launch profiles built from 16 provider templates in
  Settings → AI providers, an LM Studio model loader, and `claude-code-router`
  lifecycle management (see [AI providers](#ai-providers)).
- **Look** — 28 contrast-tested themes, four of them `glass` (window
  transparency) themes, four look-&-feel axes (density · font
  pack · glow · motion), nine layout presets plus a layout builder, and
  foldable / resizable / drag-to-rearrange panels, all in PL or EN.
- **Mission Control** — **Ctrl+Shift+M**: mail cleanup, Google Calendar,
  GitHub / Claude-budget telemetry and Agent-Reach news with Haiku summaries,
  side by side in one overlay.
- **Extras** — a **Ctrl+B** libraries & tools directory with a one-shot `/ask`
  recommender (the one deliberate exception to the zero-extra-tokens rule),
  a highlight/clip extractor, clipboard and devices widgets, optional sound &
  voice feedback, OS notifications, and a boot sequence.

---

## Getting started

![The Getting started guide on first launch](docs/screenshots/getting-started.png)
<!-- Screenshot placeholder: docs/screenshots/getting-started.png -->

1. **Install and open LunaCore** ([Download](#download) below, or
   [run it from source](#running-from-source)). You need the
   [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code/setup),
   installed and logged in.
2. **Read the Getting started guide.** It opens once on first launch. It covers
   what LunaCore is, the main shortcuts and what each feature needs. You can
   reopen it any time from **Ctrl+L → Setup → Getting started**.
3. **Open the Setup page (Ctrl+L).** Every integration gets one row:
   green = ready, yellow = needs attention, red = missing. Each row has
   **Connect/Fix** buttons, plus short steps for whatever LunaCore cannot do
   for you.

![The Setup page in Ctrl+L](docs/screenshots/setup-center.png)
<!-- Screenshot placeholder: docs/screenshots/setup-center.png -->

| Shortcut | Opens |
|----------|-------|
| `Ctrl+L` | Settings, with the **Setup** page at the top |
| `Ctrl+Shift+M` | Mission Control (mail, calendar, telemetry, news) |
| `Ctrl+Shift+N` | Life (budget, bills, goals) |
| `Ctrl+B` | Library filter and `/ask` |

**Cloud features use your own Supabase project.** This covers sync between PCs,
the phone app and phone control. Create a free project, then paste its URL and
**publishable** key into Setup → *Cloud*. LunaCore validates both and writes
`config/cloud.local.json` for you, and it refuses secret / service_role keys.
The same page links the SQL migrations, the GitHub/Google login settings, the
redirect URL (`http://127.0.0.1:*/callback`), the edge functions and a QR code
for your own phone deploy. Everything else (Google calendar/mail, YAZIO,
Agent-Reach, LM Studio, FreeLLMAPI) is optional. Mission Control, Life and
God Mode can be hidden there too.

---

## Download

**[Latest release →](https://github.com/Kotsur69/Luna-Core-HUD/releases/latest)** — Windows x64.

| File | What it is |
|------|------------|
| `LunaCore-Setup-0.26.0.exe` | Installer (NSIS). Installs **per-user, so there is no admin prompt**. Adds Start Menu and desktop shortcuts, and an uninstaller. |
| `LunaCore-0.26.0-portable.exe` | One file, no installation. Keeps its settings in a `LunaCore-config` folder **next to the `.exe`**, so it travels with a USB stick or a synced folder. |

You still need the **Claude Code CLI** installed and logged in — LunaCore runs the
real `claude`, it does not replace or reimplement it. If `claude` is not on your
`PATH`, LunaCore still opens a working shell and says so in the corner instead of
handing you a dead black rectangle.

### Windows will warn you on first launch

The binary is **not code-signed**, so SmartScreen shows *"Windows protected your
PC"*. That message means *unknown publisher*, not *malware found* — every
unsigned application gets it, and a signing certificate costs a few hundred a
year. To continue: **More info → Run anyway**.

If you would rather not trust a stranger's binary, don't: `npm install && npm run
dist` builds the exact same two files from this source tree.

---

## What LunaCore reads, writes and sends

LunaCore reads your Claude Code **credentials file**. An application that does
that without saying so plainly has no business on anyone's machine, so here is
the complete list — all of it verifiable in the linked source.

**Reads — never modifies:**

| Path | Why | Source |
|------|-----|--------|
| `~/.claude/.credentials.json` | Borrows the OAuth token the CLI already stores, to ask the API how much of your 5-hour and weekly limits are gone. A single `readFileSync`. LunaCore **never writes this file** and never refreshes the token — it rides whatever the CLI last put there. | [`src/usage.js`](src/usage.js) |
| `~/.claude/projects/**/*.jsonl` | The CLI's own transcripts. The context %, the cost estimate and the Skill Tracker durations all come from the `usage` numbers the API itself reported — measured, not guessed. | [`src/observer.js`](src/observer.js) |
| `~/.claude/skills`, `~/.claude/plugins` | Builds the skill cheat-sheet by scanning for `SKILL.md`. LunaCore **shows** what that machine has; it never installs, edits or removes a skill. | [`src/skills.js`](src/skills.js) |
| *(no file)* — node's own `os` module | Total/free RAM, per-core CPU tick counters, uptime, every 2 s, for the System widget. No file, no shell command, no process list — LunaCore can tell you the machine is at 80% RAM, never **what** is using it. Off switch: `ENABLE_TELEMETRY = false` in [`src/main.js`](src/main.js). | [`src/telemetry.js`](src/telemetry.js) |
| *(no file)* — `Get-Counter` via `powershell.exe` | GPU usage for the System widget, every 3 s. Windows-only, vendor-agnostic: the same DXGI "GPU Engine" counters Task Manager's own GPU column reads — no NVIDIA/AMD SDK. Resolves `null` (row shows `--`) off Windows or if the counter is unavailable. | [`src/gpu.js`](src/gpu.js) |
| Whatever paths the Active-Files Heatmap is currently tracking | `fs.existsSync` per file, every ~5 s, so a file deleted outside an Edit/Write (e.g. a terminal `rm`) shows as **deleted** instead of silently keeping its last diff stat. The renderer has no `fs` access itself (context isolation) — this is a narrow, read-only IPC round trip, not a directory scan. | [`src/main.js`](src/main.js) (`files:check-exist`) |
| One file in the Active-Files Heatmap, **only when you click its row** | Clicking a changed or deleted row opens a read-only modal with that file's accumulated `git diff HEAD` — the diff behind the `+`/`-` numbers. One local `git diff` (disk read, zero tokens, no PTY write, no watcher), path-checked to stay inside the session's own repo. | [`src/main.js`](src/main.js) (`files:diff`) |
| *(no file)* — the **system clipboard** — **OFF by default, opt-in** | The Clipboard widget's history. This is the only thing in this table LunaCore does **not** read unless you switch it on, and the reason is that it is the only one that would see things you never showed it — anything you copy anywhere on the machine, password managers included. Unchecked, the watcher is not running at all, not merely hidden. Checked, it polls `clipboard.readText()` every 1.2 s and keeps the last 20 text clips (clips over 4000 characters are skipped entirely). Pref: `clipboardEnabled` in `ui.local.json`. | [`src/clipboard.js`](src/clipboard.js) |
| `config/keepawake.local.json` — **only if you create it** | The path of your own keep-awake `.bat` for the **Don't sleep** switch. Read in main; the path never crosses IPC — the renderer only sends on/off. Without the file the switch is disabled. | [`src/keepawake.js`](src/keepawake.js) |
| *(no file)* — the default **microphone's** mute flag via `powershell.exe` | The Devices widget reads whether your mic is muted — on mount, after you press the button, and when you press refresh. **No poller**, and nothing here can hear anything: it is the same Core Audio endpoint property Windows' own mic-mute key sets, not an audio stream. Mute is used precisely because it is reversible and readable; LunaCore never *disables* a device. | [`src/devices.js`](src/devices.js) |

**Writes — only inside one directory:**

| Build | Directory |
|-------|-----------|
| Installed | `%APPDATA%\LunaCore\config\` |
| Portable | `LunaCore-config\`, next to the `.exe` |
| Running from a clone | the repo's own `config/` |

- `ui.local.json` — theme, language, active profile, layout preset, boot toggle,
  which panels you folded shut, any column widths you dragged, any panels
  you dragged into a different column (by their `⠿` title grip; double-click a
  grip to put that preset's panels back), and whether **auto-compact** /
  **auto-proceed** are armed
  ([`src/uiprefs.js`](src/uiprefs.js))
- `scratchpad.local.md` — whatever you typed into the scratchpad
  ([`src/scratchpad.js`](src/scratchpad.js))
- `projects.local.json` — **only when you click the "+" next to the Project
  switcher**: opens a native OS folder-picker dialog and appends the folder
  you chose (label defaults to the folder's own name). Same
  base-then-`.local.json`-override merge as every other config file — never
  touches the shipped `config/projects.json`.
  ([`src/projects.js`](src/projects.js))
- `todo.local.json` — the pin-board todo list, one list per project
  ([`src/todo.js`](src/todo.js))
- `profiles.local.json` — **only when you add or edit a profile in Settings →
  AI providers**. ⚠️ A provider's API key (GLM, Kimi, a CCR client key) is
  stored here **in plain text**, like any `.env` file. Renderer-bound copies
  are redacted — the key never crosses IPC back to the UI — but anyone who can
  read your config directory can read the key.
  ([`src/profiles.js`](src/profiles.js))
- `clipboard.local.json` — **only while the Clipboard widget is switched on**:
  the last 20 text clips, in plain text. Switching the widget off stops the
  watcher; **Clear history** deletes this file.
  ([`src/clipboard.js`](src/clipboard.js))
- `gcal-token.local.json` — **only after you click Connect Google Calendar** in
  Mission Control: the read-only Calendar refresh token, **encrypted** with the
  OS keychain (Electron `safeStorage`). If the OS offers no encryption the token
  is kept in memory only and never written. A revoked token deletes the file.
  ([`src/gcal.js`](src/gcal.js))
- `mission-news.local.json` — the News sources and topics you saved in Mission
  Control ([`src/missionnewsstore.js`](src/missionnewsstore.js))

**One folder outside that directory, only if you ask for it:** pressing **Set up
News** in Mission Control creates a Python venv, `agent-reach-venv`, next to
the config folder (in LunaCore's app-data folder), and installs the vendored
Agent-Reach's pinned dependencies into it — never into your global Python.
Delete the folder to remove it; News then asks to be set up again.
([`src/missionnews.js`](src/missionnews.js))

Nothing else anywhere on your disk is written. The shipped `config/*.json`
defaults are read-only; your overrides live beside them as `*.local.json` and are
merged on top, which is why an update can still deliver a new theme or a
corrected rate table.

**Network — two endpoints, both reads, made directly by LunaCore's own main
process:**

| Request | When | Why | Off switch |
|---------|------|-----|------------|
| `GET https://api.anthropic.com/api/oauth/usage` | every 90 s, **once per Claude account** with a usage login (staggered ~2 s apart; an account on the main `~/.claude` login reuses the main read) | Draws the usage gauge (5-hour + weekly limits per account). | `ENABLE_USAGE_METER = false` in [`src/main.js`](src/main.js) |
| `GET https://open.bigmodel.cn/…/billing/balance` or `GET https://api.openai.com/v1/dashboard/billing/…` | every 90 s, **instead of** the row above, only when the gauge's profile is GLM or has an `OPENAI_API_KEY` | Provider-aware usage (see [Usage-limits gauge](#usage-limits-gauge)). Each host only ever receives the key it issued. | same switch |
| `GET https://api.github.com/repos/Kotsur69/Luna-Core-HUD/releases/…` | **once, at launch** | Asks whether a newer LunaCore exists. | `ENABLE_AUTO_UPDATE = false` in [`src/main.js`](src/main.js) |
| `POST https://oauth2.googleapis.com/token`, `GET https://www.googleapis.com/calendar/v3/…` | **only after you connected Google Calendar**, when the Mission Control calendar loads or you flip a month | Reads your calendars and events (read-only scope). The consent itself runs in your browser with a one-shot `127.0.0.1` redirect listener. | don't connect, or revoke access in your Google account |

Set both to `false` and LunaCore's own process makes **no internet requests at
all**. What remains is loopback-only and exists only if you use local models:
the LM Studio model probe and SDK (`127.0.0.1:1234`), the LM Studio shim, and
the `claude-code-router` gateway health check (`127.0.0.1:3456`).

None of these calls `/v1/messages`, which is why *they* **cannot
spend your tokens** — see *Core constraint* below. That claim only ever
covered what this table lists: HTTP calls LunaCore's own main process makes
directly. It does **not** cover `/ask`. `/ask` does spend tokens, on purpose,
and this table has no row for it because it isn't a network call *from this
process* at all — it's a `claude` CLI process LunaCore **spawns**, and that
spawned process makes its own authenticated call under its own auth, the same
way it would if you'd typed the question into the terminal yourself. See *Core
constraint: zero extra tokens* below for what `/ask` is and why it's the one
deliberate exception, and **Runs**, just below, for exactly what gets
spawned.

**About the update check specifically.** It only *asks*. Nothing is downloaded
until you click **Download**, and nothing is installed until you click **Install
and restart** — `autoDownload` and `autoInstallOnAppQuit` are both off
([`src/update.js`](src/update.js), [`src/main.js`](src/main.js)). That is
deliberate: the release binary is **unsigned**, so an 80 MB installer arriving in
the background would be exactly the behaviour this section exists to rule out.
When you do accept an update, it is verified against the SHA-512 in `latest.yml`
fetched over HTTPS — but understand that this is *not* the same as a
code-signing check. If you would rather not rely on that, turn the check off and
download releases by hand.

The **portable build never updates itself** and says so in the UI. It has no
installation to replace, so an in-place update would silently leave a *second*,
installed copy of LunaCore on your disk — it points you at the Releases page
instead.

The UI process is additionally locked down with a Content-Security-Policy of
`connect-src 'none'`: the renderer **structurally cannot** reach the network, no
matter what it is asked to display.

**Runs:** your default shell (`powershell.exe` on Windows, `$SHELL` elsewhere)
and, inside it, the active profile's command — normally `claude`. That is the
terminal in the middle of the window, and it is a real one. If `mpv` is on
`PATH`, LunaCore also spawns one persistent `mpv --idle` process for UI sound
feedback — entirely optional and entirely local, controlled over a JSON IPC
pipe (no per-event process spawn). Without `mpv`, the HUD is identical; every
sound call becomes a silent no-op.

`/ask` (below) spawns one more process, but only when you invoke it:
`claude -p "<question>" --model sonnet --output-format json` via Node's
`execFile` ([`src/ask.js`](src/ask.js)) — a one-shot, non-interactive child,
not a PTY and not persistent, that runs once per question, prints its JSON
reply to stdout, and exits. The highlight extractor spawns a system `ffmpeg`
the same way, once per video file, sequentially, during a batch run
([`src/highlights.js`](src/highlights.js)). Neither is a network request
LunaCore's own process makes — the *spawned* `claude` CLI authenticates and
calls the API itself, exactly as it does for the terminal above.

**Mission Control** (Ctrl+Shift+M) spawns, each only when you use it:
`claude -p` one-shot jobs for mail scan / apply, calendar quick add and the News
summary (on a click — see the second exception under *Core constraint*);
`gh api graphql` for the telemetry column (when it opens, at most every 10
minutes, plus the refresh button — `gh` owns the GitHub token); and the
vendored Agent-Reach bridge, `python -I -B lunacore_fetch.py`, which fetches
your News sources from YouTube, RSS feeds, web pages (through Jina Reader),
GitHub, Bilibili and Hacker News, with a minimal environment (no API keys) and
a public-address check on every URL and redirect. **Set up News** runs
`python -m venv` and `pip install` once.

Three more, each only if you use the feature: `lms` (LM Studio's CLI, only to
wake LM Studio when it is not running), `ccr` (`claude-code-router`, started
when a CCR-routed tab spawns and stopped only if LunaCore started it), and
your own keep-awake `.bat` while **Don't sleep** is on (its whole process tree
is killed when you switch it off or quit). `lms` runs with an argument array
and no shell. `ccr` needs a shell on Windows (it is a `.cmd` shim) and so gets
only LunaCore's own fixed subcommands, never text from a config file or the
renderer. The keep-awake path goes through `cmd.exe /c` after validation:
absolute `.bat`/`.cmd` only, with every character cmd treats as syntax refused.

---

## ⚠️ Core constraint: zero extra tokens

LunaCore **must not** inject hidden system prompts, middleware, or modify the
`claude` binary. Any "smart" context analysis by an extra agent would burn the
user's context window. It works only as:

- **Passive Observer** — listens to the CLI's `stdout` stream and extracts data via
  regex on the Node.js backend (no round-trips to any model).
- **Action Injector** — GUI buttons write plain text directly to the PTY `stdin`,
  exactly as if the user typed it.

Sound/voice feedback (below) is a third, purely local category: short UI cues
and TTS voice lines played by `mpv` on interaction/threshold events. It reads
nothing from the CLI and calls no API — zero tokens for a different reason than
the two categories above: there is no model or network involved at all.

### The one deliberate exception: `/ask`

**`/ask` breaks the constraint above, on purpose — this is the one place in
LunaCore where that is true, and it needs to be said plainly rather than
discovered.** Typing `/ask <question>` into the Ctrl+B filter box and pressing
Enter (see below) spends real tokens against **your own Claude subscription**,
through the `claude` CLI's own authenticated session (`claude -p --model
sonnet`) — not a separate API key LunaCore holds, and not the OAuth-usage read
described above.

What keeps this from being the "smart context analysis" the paragraph above
rules out:

- **Explicit and opt-in, every time.** It runs only when you type `/ask`
  followed by a question and press Enter. Never on a keystroke, never on a
  timer, never as a side effect of opening the directory, filtering it, or
  anything else in the HUD.
- **A single, bounded call, not a standing agent.** `runAsk()`
  ([`src/ask.js`](src/ask.js)) spawns one `claude -p` child process via
  `execFile` — no PTY, no terminal tab, no persistent process. It runs once,
  prints its JSON reply, and exits; nothing is left running afterward, and
  nothing calls it again on its own.
- **You asked; the CLI answered.** That is the entire feature. What this
  section exists to prevent is LunaCore silently deciding *for you* that a
  moment calls for model analysis. Typing `/ask` is you deciding that — the
  same decision as typing a question straight into the terminal, just routed
  through a headless, one-shot call instead of the interactive session.

`/ask` is not filed under Passive Observer or Action Injector above because it
is honestly neither: it reads no terminal stream and injects nothing into a
PTY. It is its own category — a narrow, explicit hole cut into the zero-token
rule, not a fit forced into either existing bucket. See [What LunaCore reads,
writes and sends](#what-lunacore-reads-writes-and-sends) above for the
network-table caveat this creates, and below for what `/ask` actually does.

### The second deliberate exception: Mission Control jobs

Mission Control's **Scan** (mail), **Apply**, calendar **quick add** and News
**Scan and summarise** each spend tokens the same way `/ask` does: one
headless `claude -p` call (Haiku by default, picker in the mail column) under
your own subscription, never on a timer, never as a side effect. Every result
shows what it cost. The same rules hold: explicit, one bounded call, nothing
left running. The calendar agenda, the GitHub telemetry and the News *fetch*
cost no tokens at all.

### The third deliberate exception: weekly review and briefs

These are the only model calls LunaCore makes **on its own schedule**, so they
are listed one by one. Each is a single headless `claude -p` call (Haiku by
default, its own model picker), each saved result shows what it cost, and
nothing is left running.

- **Weekly review** ([`src/weeklyreview.js`](src/weeklyreview.js)) - once a
  week, Sunday 20:00 local; a PC that was off catches up last week's review on
  the next launch. Never twice for the same ISO week. A lean call with **no
  tools**: it only sees the week's numbers collected locally
  ([`src/weeklycollect.js`](src/weeklycollect.js) - hours, Claude cost,
  commit counts, to-dos, goals, budget category totals, YAZIO / check-in
  averages; no file paths). **Generate now** on the Life dashboard's Week tab
  runs it on click (asks before overwriting). The result is emailed to your
  own Gmail address unless you turn that off in Life Settings.
- **Weekly brief** ([`src/missionbrief.js`](src/missionbrief.js)) - once per
  ISO week, on the first launch on Monday or later. Its only tools are Gmail
  `search_threads` and `get_thread` (read-only; every other connector tool is
  denied by name).
- **Daily brief** - the same, but **only on the Brief me button** in Mission
  Control, never scheduled.

History is local: `config/mission-weekly.local.json` (12 weeks) and
`config/mission-brief.local.json` (12 weekly + 14 daily briefs). The
correlations on the Week tab are computed locally with no model at all.

---

## Architecture

```
┌─────────────────────┬───────────────────────────────┬─────────────────────┐
│  LEFT PANEL         │       CENTER (Terminal)       │   RIGHT PANEL       │
│  (Controls)         │                               │   (Status Monitor)  │
├─────────────────────┤  ● LED: working / waiting     ├─────────────────────┤
│ [⚡ COMPACT CONTEXT]│  [tab][tab][tab]          [+] │  Context Window bar │
│                     │  [Ctrl+K] command palette     │  (of the ACTIVE tab)│
│ Auto-compact toggle │     xterm.js render area      │  + burn sparkline   │
│ Theme/lang/boot     │                               │  Usage limits       │
│ Project (cwd)       │  Claude CLI interactive       │  Skill Tracker      │
│ Profile switcher    │  session (node-pty process)   │  tiles              │
│ Action cheat-sheets │                               │  Localhost ports    │
│ Prompt library      │                               │  Scratchpad         │
│ Skill cheat-sheet   │                               │                     │
│ (panel scrolls)     │                               │  (panel scrolls)    │
└─────────────────────┴───────────────────────────────┴─────────────────────┘
```

**Data flow:**

| Direction | Path |
|-----------|------|
| Passive Observer (terminal) | `session.proc.onData` → IPC `pty:data` `{sessionId, data}` → that tab's `xterm.write()` |
| Passive Observer (Skill Tracker) | `TranscriptWatcher` → `toolEventsFromLines()` + `foldToolEvents()` pair each `tool_use` id with the `tool_result` that closes it → IPC `metrics:tools` `{events:[{phase,id,tile,at}]}` → `skilltracker.js` sweeps a tile for the tool's **real duration**. The old `detectTools()` stdout scan (ANSI strip + `Name(` regex) stays as a backstop — it broke silently when the TUI changed how it renders a tool call — and still sends the flat `{tiles}` blink. |
| Passive Observer (Context %) | per-session `TranscriptWatcher` tails **one pinned** `~/.claude/projects/<cwd>/<session>.jsonl` → real `usage` tokens → IPC `metrics:context` → that tab's bar |
| Passive Observer (Active-Files Heatmap) | rides the **same** `metrics:tools` events as the Skill Tracker (widened with `input.file_path` + the CLI's own `structuredPatch` diff stat) → `activefiles.js` folds `start`/`end` into per-file `+`/`-` counts and a live pulse. Two self-heal sweeps on its own 5 s timer: `clearStaleInProgress()` (a pulse can't outlive `MAX_LIVE_MS`) and `refreshDeleted()` (IPC `files:check-exist` → `fs.existsSync`, flags a row `.is-deleted` if the file is gone). Clicking a changed or deleted row → IPC `files:diff` → read-only `git diff HEAD` modal (local read, zero tokens, path-checked inside the session's repo) |
| Project add (button) | "+" next to the Project switcher → IPC `projects:pick-folder` (native OS dialog, main process) → IPC `projects:add` (writes `config/projects.local.json`) → switcher re-renders and immediately restarts the active tab into the new folder |
| Session control | `sessions:create` / `:close` / `:activate` → main owns the `sessions` Map → broadcast `sessions:update` → tab bar rebuilds |
| Action Injector (keyboard) | `xterm.onData` → IPC `pty:write` → `ptyProcess.write()` |
| Action Injector (button) | `runCommand('/compact')` → IPC `pty:command` → writes `/compact\r` |
| Action Injector (prompt) | `pastePrompt(text, submit)` → IPC `pty:paste` → writes `ESC[200~ text ESC[201~` (bracketed paste), then `\r` only if `submit` |
| Action Injector (palette) | Ctrl+K overlay aggregates actions/cheat-sheets/prompts/skills → fires the **existing** injector for the chosen row (no new PTY channel) |
| Passive Observer (sparkline) | second `metrics:context` listener buffers the same `usage` samples → SVG sparkline + tok/min + ETA to 85% |
| Passive Observer (usage gauge) | `UsageWatcher` → `getAdapterForProfile()` picks a provider adapter (Claude / GLM / OpenAI / local) → Claude: CLI's OAuth token from `~/.claude/.credentials.json` → **GET** `api.anthropic.com/api/oauth/usage` → IPC `usage:update` → normalized `limits[]` → 5h + weekly bars (read-only, never `/v1/messages`) |
| Prefs (theme/language/boot) | `getThemes()`/`getUiPrefs()`/`setUiPrefs()` → IPC `themes:list` / `ui:get` / `ui:set` → reads `config/themes.json`, persists `config/ui.local.json`; renderer writes CSS tokens + xterm palette live |
| Settings overlay (Ctrl+L) | Ctrl+L / chip overlay (`termcustom.js`) → `getUiPrefs()`/`setUiPrefs()` (same `ui:get`/`ui:set` channel above). Two sections: **terminal appearance** — 10 `term*` keys, global not per-tab → `applyTerminalAppearance()` sets `term.options.*` on every tab (font/cursor/scrollback; needs `allowTransparency: true` at construction or alpha is ignored), composes background opacity into `theme.background`, writes CSS var `--term-blur` for the `backdrop-filter` on `.terminal__pane`, and a custom background image (`termBgImage`, a `data:` URI — CSP's `img-src` allows nothing else — via the new IPC `termcustom:pickBgImage`, which opens a native file dialog and reads the file **in main**, renderer never touches fs); and **sound & startup** — the sound toggle/volume/keystroke-variant/"all done"-minutes/read-output controls and the boot-sequence toggle, moved here from the left `appearance` panel (2026-08-13) to declutter it |
| Boot sequence | renderer-only overlay: CSS drives every pixel of motion, JS only stamps `animation-delay` on the log rows and removes the node. No IPC, no PTY, no tokens |
| Sound/voice feedback | UI event → `sfx.*()`/`voice.*()` (renderer, throttled) → IPC `sound:play` `{key, opts}` → `resolveSoundFile()` (`config/sounds.json`) → `soundManager.play()` (persistent `mpv --idle` process, JSON IPC socket) |
| Clickable `file:line` links | `registerLinkProvider` (`termlinks.js`, `parseFileLinks()`) detects `src/foo.js:123` tokens per line → click → IPC `editor:open` `{sessionId, file, line, col}` → main runs `resolveInRoot(session.cwd, file)` (rejects `..`, absolute-outside, NUL, non-file) → `buildEditorInvocation()` (`config/editor.json`: `command` + `args` with `{file}`/`{line}`/`{col}`, or `""` → `$VISUAL`/`$EDITOR` `+line`) → `editorLaunch.js` starts it (args array, `shell:false`; a Windows `.cmd` launcher such as `code.cmd` through the system `cmd.exe` with every argument quoted). No editor: the file is shown in its folder, never opened with the OS default. No PTY write, no network |

The Context Window % divides live `usage` tokens by the window
[`src/models.js`](src/models.js) reports for the detected model — **not** a fixed
constant. Current Claude models are 1M (Opus 5, Opus 4.8/4.7/4.6, Sonnet 5,
Sonnet 4.6, Fable 5); Haiku 4.5 is the 200k exception. A model missing from that
table falls back to 200k, so the bar reads far too high — see
[Keeping the model tables current](#keeping-the-model-tables-current).

Security: the renderer has **no** direct Node.js access. All IPC goes through a
`contextBridge` preload (`contextIsolation: true`, `nodeIntegration: false`), and
a Content-Security-Policy in `index.html` starts from `default-src 'none'`,
opening only what is genuinely needed — `script-src 'self'`, `connect-src 'none'`.
`style-src` keeps `'unsafe-inline'` because xterm.js injects its own `<style>`
elements; scripts need no such exemption, which is why the boot failsafe lives in
`boot-failsafe.js` rather than inline.

---

## Tech stack

| Component | Technology |
|-----------|------------|
| Desktop framework | Electron 43 |
| Terminal core | [`@lydell/node-pty`](https://www.npmjs.com/package/@lydell/node-pty) + [`@xterm/xterm`](https://www.npmjs.com/package/@xterm/xterm) + `@xterm/addon-fit` |
| Frontend | Vanilla HTML / CSS / JS (swappable themes via CSS custom properties, PL/EN i18n) |
| Audio — cues & voice (optional) | [`mpv`](https://mpv.io/) — persistent `--idle` process, controlled over a JSON IPC socket. Not an npm dependency and not bundled; LunaCore just looks for it on `PATH` at launch. |
| Audio — keystrokes | Web Audio (`keysynth.js`) — real recordings in `assets/keysounds/` sliced into per-hit samples in-process. No `mpv`, no npm dependency. |

> **Why `@lydell/node-pty` instead of `node-pty`?** It ships prebuilt N-API
> binaries, so it installs **without** node-gyp / Visual Studio Build Tools — one
> binary works across Node and Electron versions. The original `node-pty` requires
> a working C++ toolchain and fails to detect very new Visual Studio releases.
>
> That "works across versions" claim was cashed in on 2026-08-09: the Electron
> 33 → 43 upgrade moved the Node ABI from **125 to 148**, which breaks any
> V8-bound addon. This one did not notice, because N-API is ABI-stable by
> contract — one prebuilt binary per *platform*, not per *ABI*.

---

## Running from source

Requirements: **Node.js 18+** (tested on 24) and **Git**. No C++ build tools needed.

```bash
git clone https://github.com/Kotsur69/Luna-Core-HUD.git
cd Luna-Core-HUD
npm install
npm start
```

On launch, LunaCore spawns your default shell (`powershell.exe` on Windows,
`$SHELL` elsewhere) and auto-runs `claude` (the active profile's `command`).
Make sure the Claude Code CLI is installed. If it was installed to
`~/.local/bin` (the native-installer default) and that directory isn't on your
`PATH`, LunaCore prepends it to the session `PATH` automatically — so `claude`,
the profile auto-start, and the cheat-sheet buttons all resolve without you
having to fix `PATH` by hand.

To start in a bare shell instead of auto-launching `claude`, pick the
**Sama powloka (bez claude)** profile in the left panel, or set the active
profile's `command` to `""` in [`config/profiles.json`](config/profiles.json).

---

## Project layout

```
Luna-Core-HUD/
├── package.json
├── src/
│   ├── main.js            # main process: window + PTY + IPC channels
│   ├── observer.js        # Passive Observer: tool detection + transcript tailing
│   ├── models.js          # context-window size + pretty model label (pure, no I/O)
│   ├── rates.js           # per-model price table → session cost estimate (pure + config read)
│   ├── profiles.js        # load/validate launch profiles from config/
│   ├── ports.js           # localhost port scanner (listen ports + PID→process)
│   ├── cheatsheets.js     # load/validate action cheat-sheets from config/
│   ├── skills.js          # scan skill dirs → categorized skill cheat-sheet
│   ├── prompts.js         # load/validate multi-line prompt library from config/
│   ├── libraries.js       # load/validate the Ctrl+B recommended libraries & tools catalog from config/
│   ├── ask.js             # headless claude -p tool recommender for the Ctrl+B directory (/ask)
│   ├── highlights.js      # batch tail-trim of video clips via system ffmpeg
│   ├── scratchpad.js      # read/write the local scratchpad note file
│   ├── projects.js        # load/validate working directories (~ expansion)
│   ├── hotkeys.js         # pure: which tab Alt+←/→ means, which project Alt+1..9 means
│   ├── localized.js       # {pl,en} config values: validate/normalize + merge keys (never resolves)
│   ├── theme.js           # load/validate themes from config/ (FALLBACK cyberpunk)
│   ├── uiprefs.js         # read/write UI prefs (theme + language + boot + profile + sound) → ui.local.json
│   ├── usage.js           # UsageWatcher + per-provider adapters (Claude OAuth, GLM, OpenAI, local) → normalized limits
│   ├── providers.js       # AI-provider templates (config/providers.json) → launch profiles
│   ├── profileinput.js    # allow-list for profile add/edit payloads coming over IPC
│   ├── sessionenv.js      # strips inherited CLAUDE_CODE_* session markers, keeps a profile's own
│   ├── locallaunch.js     # LM Studio tab prep: model-tier mapping, context size, lean flags
│   ├── lmstudio.js        # LocalModelWatcher: which model a local endpoint has loaded
│   ├── lmstudiosdk.js     # load/unload models through @lmstudio/sdk
│   ├── lmstudiocli.js     # `lms` CLI wrapper (wakes LM Studio, lists downloaded models)
│   ├── lmstudioshim.js    # token-guarded loopback shim in front of LM Studio's Anthropic endpoint
│   ├── ccr.js             # claude-code-router detect / start / stop / open UI
│   ├── ccrcontrol.js      # ccr:* IPC handlers + client-key test
│   ├── overnight.js       # God Mode overnight guard: power-save blocker + LM Studio watchdog
│   ├── keepawake.js       # "Don't sleep" switch: runs / kills your keep-awake .bat
│   ├── todo.js            # per-project To-Do list persistence + validation (task cards)
│   ├── intake.js          # Luna MCP server: luna_todo_add/list/update for LunaCore tabs
│   ├── worktrees.js       # git worktree per tab / per God Mode package (add, remove)
│   ├── orchestra.js       # God Mode v2 run controller: plan -> launch -> supervise -> finalize
│   ├── orchestraPlan.js   # headless `claude -p --json-schema` planner + plan validation
│   ├── orchestraSupervisor.js # pure rules: markers, nudges, schedule, escalation, overlap, restore
│   ├── orchestraFinish.js # per-worker finish: commit leftovers, verify, push the branch
│   ├── orchestraFinalize.js # end of run: integrate, clean up worktrees, to-do notes, report
│   ├── orchestraIntegrate.js # PRs via gh, or merge into the base branch with verify
│   ├── orchestraReport.js # run report markdown + stall notes (pure)
│   ├── orchestraStore.js  # orchestra.local.json persistence
│   ├── orchestraDeps.js   # per-package node_modules: install queue, check, temp-folder self-heal
│   ├── orchestraHoldWatch.js # a 'noNodeModules' hold re-checks every 60 s and resumes on its own
│   ├── orchestraRecover.js # recovery playbook: known stall causes -> automatic fix, one ask
│   ├── plainFs.js         # Electron's original-fs for deleting / walking real folders (no asar lock)
│   ├── reportHtml.js      # standalone HTML report page (run report, weekly review)
│   ├── mailHtml.js        # readable, escaped HTML alternative of a plain-text email
│   ├── sounds.js          # load config/sounds.json → resolveSoundFile(key, opts) (pure + config read)
│   ├── soundManager.js    # persistent `mpv --idle` process + its JSON IPC socket
│   ├── usagesnapshot.js   # `usage` snapshot writer + reader (shared with the phone)
│   ├── repossnapshot.js   # `repos` snapshot: git-station status per repo, no paths (shared)
│   ├── godmodesnapshot.js # `godmode` snapshot: recent God Mode runs (shared)
│   ├── snapshotputs.js    # puts the repos / godmode snapshots after each refresh
│   ├── hostmain.js        # `--host`: headless boot, tray, heartbeat, wiring of the host modules
│   ├── hostsetup.js       # first run (login -> pairing -> ready) + tray / dialog strings
│   ├── hostdefault.js     # `--make-default` -> the synced `host:default` unit
│   ├── hostsnapshot.js    # `host` heartbeat snapshot writer + reader (shared)
│   ├── hostcanon.js       # canonical JSON of grants, commands, pairing (shared, signed bytes)
│   ├── hostpairing.js     # passkey pairing (QR proof, or 6 digits) -> host-keys.local.json
│   ├── hostpairwindow.js  # the window with the QR code
│   ├── hostauth.js        # the gate: passkey grant + session-key command signatures, nonces
│   ├── hostcommands.js    # host_commands loop: claim, verify, run, finish
│   ├── hostactions.js     # news.scan, git.fetchAll, repo.clone handlers
│   ├── hostrepos.js       # auto-clone of synced projects + repo.clone URL rules
│   ├── hostchat.js        # one `claude` stream-json child per phone session (chat.* handlers)
│   ├── hostchattabs.js    # read-only HUD tabs for phone sessions
│   ├── hostevents.js      # host_events writer + reader (shared): the chat feed
│   ├── hostpush.js        # asks the push edge function for approval / done / usage alerts
│   ├── preload.js         # secure contextBridge → window.lunacore
│   └── renderer/
│       ├── index.html     # 3-panel layout
│       ├── i18n.js        # PL/EN dictionary + t() (IIFE → window.i18n only)
│       ├── renderer.js    # entry point only: imports the modules, runs the initialisers
│       ├── styles.css     # LunaCore theme tokens (:root custom properties)
│       └── modules/       # one file per concern, ES modules (see A1 below)
│           ├── bus.js         # subscriber lists: context / language / per-tab view state
│           ├── feeds.js       # one IPC listener per process-wide channel, fanned out on the bus
│           ├── registry.js    # widget table + spec validation (DOM-free, unit-tested)
│           ├── host.js        # mounts a widget from its <template> into a slot, and back out
│           ├── thresholds.js  # the context-percentage thresholds every meter reads
│           ├── util.js        # t() shortcut + loc() for config values + pulse()
│           ├── localize.js    # pickLocalized(): resolve a {pl,en} config value (pure)
│           ├── terminals.js   # one xterm per tab + the `term` facade + fit/resize
│           ├── sessions.js    # tab bar + the ONLY place pty IPC is routed
│           ├── context.js     # Context Window bar, model badge, cost line
│           ├── spark.js       # burn-rate sparkline + tok/min + ETA
│           ├── usage.js       # 5h / weekly limit meter
│           ├── led.js         # working-vs-waiting LED
│           ├── ptystatus.js   # pty status line
│           ├── skilltracker.js# tool tiles
│           ├── actions.js     # the physical COMPACT button
│           ├── autocompact.js # armed auto-compact
│           ├── palette.js     # Ctrl+K command palette
│           ├── switchers.js   # profile + project selects
│           ├── ports.js       # localhost port tracker
│           ├── cheatsheets.js # config-driven command buttons
│           ├── prompts.js     # prompt library
│           ├── libraries.js   # Ctrl+B directory overlay: state (grid/detail/results, filter, keyboard nav)
│           ├── librariesview.js # nodes the directory overlay is built from (tiles, rows)
│           ├── libicons.js    # category icon slugs → inline SVG
│           ├── ask.js         # /ask overlay: state/orchestration (askLibraries() bridge, four render states)
│           ├── askview.js     # nodes the /ask panel is built from (summary, recommended/suggestion cards)
│           ├── askcommand.js  # pure /ask command parsing (isAskCommand, parseAskQuery)
│           ├── highlights.js  # highlight extractor panel: state/orchestration
│           ├── highlightsview.js # nodes the highlight extractor panel is built from
│           ├── highlightscommand.js # pure highlight extractor validation + progress-event mapping
│           ├── skills.js      # skill cheatsheet
│           ├── scratchpad.js  # local notepad
│           ├── appearance.js  # theme + language + sound prefs (toggle, volume, keystroke variant)
│           ├── sound.js       # sfx.*()/voice.*() triggers → window.lunacore.playSound(); owns keystroke throttle
│           └── boot.js        # startup sequence
├── config/
│   ├── profiles.json      # launch profiles (profiles.local.json overrides, gitignored)
│   ├── projects.json      # working directories (projects.local.json overrides, gitignored)
│   ├── cheatsheets.json   # action cheat-sheets (cheatsheets.local.json overrides)
│   ├── prompts.json       # prompt library (prompts.local.json overrides, gitignored)
│   ├── providers.json     # AI-provider templates (read-only catalog)
│   ├── libraries.json     # Ctrl+B recommended libraries & tools catalog (libraries.local.json overrides, gitignored)
│   ├── themes.json        # visual themes (themes.local.json overrides, gitignored)
│   ├── rates.json         # per-model token prices for the cost HUD (rates.local.json overrides)
│   ├── sounds.json        # sfx/voice event → file + volume (keystroke: 4-way variant list)
│   ├── editor.json        # editor for clicked file:line links ({file}/{line}/{col}; editor.local.json overrides)
│   ├── ui.local.json      # persisted theme + language + boot + last profile + sound prefs (gitignored)
│   ├── orchestra.local.json # the current God Mode v2 run, for restart/resume (gitignored)
│   └── scratchpad.local.md # your scratchpad notes (created on first save, gitignored)
├── mobile/                # the phone PWA (Vite), deployed to Vercel
│   ├── public/push-sw.js  # service worker that shows Web Push notifications
│   └── src/
│       ├── hostkey.js     # non-extractable session key, passkey grant, signs commands
│       ├── hostpair.js    # phone side of the pairing (passkey + QR proof, or 6 digits)
│       ├── scan.js        # the QR scanner (camera frames -> text)
│       ├── hostsend.js    # sends one signed command and waits for its result
│       ├── hostmodel.js   # pure helpers of the Host page
│       ├── push.js        # PushManager subscription -> push_subscriptions
│       └── views/         # pages: repos.js, godmode.js, host.js, pair.js, usage.js, ...
├── supabase/
│   ├── migrations/        # snapshots kinds, host_commands, host_pairings, host_events, push tables
│   └── functions/push/    # Web Push edge function (core.mjs logic, index.js Deno entry)
├── scripts/
│   ├── Luna Host.bat      # Windows: start (or switch to) host mode, make it the default
│   ├── Luna Host.command  # macOS: pull, npm ci when needed, caffeinate, host mode
│   └── probe-claude-stream.js # records the claude stream-json control protocol
├── helpers/sounds/        # bundled audio: sfx/*.wav (placeholders), voice/*.mp3 (real, Edge-TTS)
├── test/                  # unit tests over the pure modules (`npm test`, node --test)
├── FUTURE_PLAN.md         # short roadmap: next steps, owed live checks, known issues, kept ideas
├── LUNA_HUD_SPECIFICATION.md # orientation, module inventory, widget recipe, idea record
├── docs/                  # plans by state (done_docs/, tbc_docs/, untouched_docs/) + reference/ (ENGINEERING_NOTES.md, FREE_PROVIDERS.md)
└── README.md
```

---

## Widgets

A panel block that can be mounted into any slot and taken back out:

```js
defineWidget({
  id: 'ports',
  titleKey: 'ports.title',   // i18n key — a literal would freeze the HUD into one language
  template: 'w-ports',       // <template> in index.html
  mount(root) {              // root.querySelector only — ids exist only once mounted
    const off = onPortsUpdate(render);
    return () => off();      // cleanup: undo every subscription and timer
  },
});
```

**A module that grabs its elements at import time cannot be a widget.** This is
the trap every remaining conversion will hit: `skilltracker.js` used to fill its
tile map from `document.querySelectorAll('.skill-tile')` at import, which matches
nothing once the markup lives in an inert `<template>` — no error, no console
output, the tiles just never light again. Look up elements in `mount(root)`, and
prefer leaving the collection **empty** rather than `null` while unmounted, so
the render loops degrade to no-ops instead of needing a guard each.

**Not every subscription belongs in `mount()`.** The rule that survived the
`context` conversion: *subscriptions that maintain state stay module-scope; only
DOM work is per-mount.* `activeContext` is a **non-replaying** channel, unlike
`portsUpdate` / `usageUpdate` — disposing it on unmount would drop samples for
good, and `spark.js` measures a rate across a 5-minute window, so a gap does not
just lose pixels, it makes the tok/min figure and the ETA **wrong**. Keep the
subscription, make the *render* a no-op. Same reasoning keeps `skilltracker`'s
`open` map alive while its tiles are gone.

**One section can be owned by two modules.** `context` is the first such widget:
`context.js` owns the bar, badge and cost line, `spark.js` owns the sparkline and
burn rate, both inside one `.panel__section`. The contract gives one root to one
`mount()`, so `context.js` composes it — `spark.js` exports `mountSpark(root)`
returning its own disposer. The failure mode to watch for is *half* a block going
inert: a bar that works perfectly above a permanently empty sparkline, which is
easy to skim straight past. The probe counts them separately (`rows.spark`) for
exactly that reason.

That composition is also why `CTX_WARN_HIGH` / `CTX_WARN_MID` now live in
**`modules/thresholds.js`** (no imports, no DOM) with four readers — `context`,
`spark`, `autocompact`, `sessions`. Left in `context.js`, importing `mountSpark`
would have closed a genuine import cycle that worked only by accident, and its
near-miss form is silent: thresholds arriving `undefined` mean a bar that never
turns red and an auto-compact that never fires, with nothing on screen saying so.

Markup stays authored as HTML inside `<template id="w-…">` and is cloned on
mount, so the live DOM is identical to what static markup produced — the
conversion needs no CSS changes. Each template holds **exactly one root
element**, which becomes the widget root.

**IPC listeners never live in a widget.** `preload.js` exposes subscriptions as
`ipcRenderer.on(...)` with no removal, so a remounted widget could never undo
one. `modules/feeds.js` owns one listener per process-wide channel and re-emits
on the bus, whose subscriptions *do* return disposers. The feed channels replay
their last payload, so a widget mounted between two polls paints immediately
instead of waiting up to 90 s for the next usage tick.

### Checking a widget really tears down

Nothing in normal use unmounts anything, so a forgotten disposer is invisible —
the widget simply renders twice per event forever. Two handles:

```
npx electron . --luna-probe     # remounts every widget 3×, prints bus
                                # subscriber counts before/after, quits
```

```js
__luna.stats()            // subscribers per bus channel (DevTools console)
__luna.remount('ports')   // then compare — counts that grew mean a leak
```

Equal counts mean clean teardown; `rows` carries one entry per converted widget,
and a `1` there means that widget mounted exactly once, neither missing nor
duplicated.

**Add a marker when you add a widget.** `rows` is a hand-written list, so it
degrades in the one direction nobody notices: it keeps proving the widgets that
were there when it was written, and says nothing about any added since. It had
drifted seven widgets behind by 2026-08-17 (`media`, `sessiontimeline`,
`devices`, `todo`, `clipboard`, `mcp`, `git`) — all fine, but none of them
checked. Last full run (2026-08-31, v0.10): 25 widgets mounted and remounted
with 20/20 row markers at `1`, bus counts identical across three remount passes,
all nine presets cycled and back to `classic`, and all 28 themes cycled with
`themeTokensLeaked` and `themeTokensLost` both empty.

One number is still open from that run: `langChange` goes 24 → 25 across the
*layout and theme* passes (not the remount passes, where a widget disposer leak
would show). Unattributed so far. Note that a worktree checkout cannot run the
probe without its own `npm install` — Electron fails to resolve
`@lydell/node-pty` and dies before the window paints.

The probe has a blind spot worth remembering: it counts **bus subscribers**, so a
leaked `setInterval` is invisible to it. `usage` (a 30 s countdown) and
`skilltracker` (its reconcile loop) both own timers that cleanup has to clear —
the symptom of getting that wrong is a tile sweeping faster after a remount, not
a number the probe reports.

**A disposer cancels effects but commits pending user intent.** The probe cannot
catch the difference. The scratchpad autosaves on a 500 ms debounce, so a
cleanup that merely cleared the timer would silently drop whatever you typed last
if the widget unmounted mid-pause — it flushes the save instead. Rule of thumb:
if a timer's callback writes something the user typed, cleanup must flush it;
purely visual ticks just stop.

`src/renderer/package.json` marks the folder `"type": "module"`, which lets Node
load these files directly — `node --check src/renderer/modules/*.js` works, and
the test suite can reach renderer modules.

**A render may write to the DOM, never read from it.** The list builders
(`cheatsheets`, `prompts`) used to recover which groups you had expanded by
querying the live nodes just before replacing them. That is fine for a language
switch, where the old nodes are still there — and loses everything on a remount,
where they are not. If a render needs to know something, that something is state
and belongs at module scope; the DOM is an output. The corollary is worth keeping
too: **chosen state must be stored, derived state must not be.** The skill
filter's query is chosen (you typed it, so it survives a remount); which
categories are expanded is derived from it, so it rebuilds itself.

**All 13/13 blocks converted (done 2026-08-03):** the entire right panel
(`ports`, `scratchpad`, `usage`, `skilltracker`, `context`), plus `autocompact`,
the left-panel list builders (`cheatsheets`, `prompts`, `skills`),
`switchers`/`actions`/`appearance`, and `terminal` last (it owns the xterm panes
and opts out of remounting — see §A2f). A `[data-slot]` placeholder is
`display: contents`, so converted and unconverted blocks sat side by side
without disturbing the flex layout during the migration. Conversion order and
the reasoning behind the contract are in
[`docs/reference/ENGINEERING_NOTES.md`](docs/reference/ENGINEERING_NOTES.md) §A2a–§A2f.

---

## Roadmap

| Phase | Focus | Status |
|-------|-------|--------|
| 1 | Electron + `node-pty` + `xterm.js` interactive terminal | ✅ done |
| 2 | IPC channel + working `⚡ COMPACT CONTEXT` button | ✅ done |
| 3 | Passive Observer → context % bar (real tokens) + Skill Tracker tiles | ✅ done |
| 4 | Profile management (LM Studio / Codex endpoints via JSON) | ✅ done |
| + | Backlog: localhost ports tracker, action cheat-sheets, skill cheat-sheet | ✅ done |
| + | Prompt library (multi-line reusable prompts, bracketed-paste injection) | ✅ done |
| + | Working/waiting LED + local scratchpad | ✅ done |
| + | Command palette (Ctrl+K), token burn-rate sparkline | ✅ done |
| + | Theming system (5 themes, live switch) + PL/EN language switch | ✅ done |
| + | Usage-limits gauge (5-hour + weekly windows, OAuth `/usage` read) | ✅ done |
| + | Armed auto-compact toggle + scrollable right panel | ✅ done |
| + | CWD / project switcher (per-repo working directory) | ✅ done |
| + | Cyberpunk boot sequence + global reduced-motion support | ✅ done |
| + | Multi-session tabs (N PTYs, per-tab profile / cwd / context) | ✅ done |
| A3 | Test harness — `npm test` → 71 unit tests over the pure modules | ✅ done |
| B1 | Persist active profile (relaunch into the last-used one) | ✅ done |
| B2 | Context-limit auto-detect (200k vs 1M, self-correcting) | ✅ done |
| B3 | Model badge — model + detected window, all 5 themes | ✅ done |
| B4 | Session cost/time HUD — elapsed time + token→$ estimate | ✅ done |
| A1 | Split `renderer.js` → 57-line entry point + 21 ES modules | ✅ done |
| B8 | Skill Tracker shows a tool's **real duration** (sweep, not a blink) | ✅ done |
| B5–B7 | Port filter toggle, copy-transcript-path, skill search box | ✅ done |
| A2 | Widget contract + teardown probe — all 13 blocks converted: **right panel** (`ports`, `scratchpad`, `usage`, `skilltracker`, `context`), `autocompact`, left-panel list builders (`cheatsheets`, `prompts`, `skills`), `switchers`/`actions`/`appearance`, and `terminal` last | ✅ done |
| + | PL/EN localization of `config/*.json`, not just the UI chrome | ✅ done |
| + | Optional sound & voice feedback (mpv-based sfx cues + TTS voice lines, Appearance panel controls) — click/keystroke sfx, usage-threshold voice cues, task-complete, approval-prompt and startup-greeting triggers, plus offline-SAPI read-output-aloud | ✅ done (see [`DONE_SOUNDS_IMPLEMENTATION_PLAN.md`](docs/done_docs/DONE_SOUNDS_IMPLEMENTATION_PLAN.md)) |
| + | Active-Files Edit Heatmap — real `+`/`-` diff-stat counts per file, live-edit pulse, self-heal, deleted-file indicator | ✅ done (see [`DONE_ACTIVE_FILES_HEATMAP_PLAN.md`](docs/done_docs/DONE_ACTIVE_FILES_HEATMAP_PLAN.md)) |
| + | Multi-repo project switching — "+" button, native folder picker, writes `projects.local.json` | ✅ done |
| + | GPU usage row in the System widget (Windows, Task-Manager-style counters) | ✅ done |
| + | Ctrl+B recommended libraries & tools directory — filterable catalog, validated id→URL resolution (shipped in `f989b36`/`c72cfef`; this README caught up in v0.12.0) | ✅ done |
| + | `/ask` — one-shot `claude -p` tool recommendation inside the Ctrl+B filter box (the one deliberate, user-triggered exception to the zero-token constraint) | ✅ done |
| + | Highlight/clip extractor — batch tail-trim via system `ffmpeg`, reachable from its own chip or an `/ask` "Run it" suggestion | ✅ done |
| + | AI providers — 16 provider templates (incl. native Codex/Gemini CLI + OpenRouter free), profile CRUD in Settings, LM Studio model loader via the SDK, full harness on local models, `claude-code-router` lifecycle (v0.13.0, see [AI providers](#ai-providers)) | ✅ done |
| + | God Mode overnight guard (sleep blocker + LM Studio watchdog), "Don't sleep" switch, longer To-Do items, scroll-aware To-Do drag-and-drop (v0.13.0) | ✅ done |
| + | Provider-aware usage gauge (Claude, Codex, GLM, Kimi, Gemini, OpenRouter, local) — shows only the active tab's provider limits (v0.17.0) | ✅ done |
| + | Window transparency — the `glass` theme family (Win11 acrylic), tunable (v0.11.0) | ✅ done |
| v2 | God Mode v2: task intake (Luna MCP + `/luna-plan`), worktree tabs, per-tab runs, headless planner + plan board | ✅ done (v0.14.0) |
| MC | Mission Control (Ctrl+Shift+M): Gmail cleanup, Google Calendar API + quick add, GitHub / Claude-budget telemetry, Agent-Reach News with Haiku summaries (v0.14.0) | ✅ done |
| MC2 | Weekly review + email, Morning brief, Claude % per project, focus time, X / Reddit + presets, goals, trackday weather, Life dashboard — see [`docs/done_docs/DONE_MISSION_CONTROL_ROADMAP.md`](docs/done_docs/DONE_MISSION_CONTROL_ROADMAP.md) | ✅ done (v0.17.0) |
| v2 | God Mode v2 supervisor + integrator: DONE markers, verify + push per worker, Retry, kill switch, scheduled start, Sonnet→Opus escalation, file-overlap guard, PRs / merge, run report ([`DONE_ORCHESTRATOR_PLAN.md`](docs/done_docs/DONE_ORCHESTRATOR_PLAN.md)) | ✅ done, live-run 2026-10-20 |
| v2 | God Mode never blocks: self-healing dependency merge, integration skips bad packages, retry ladder, end-of-run self-check + fix-up worker, morning report, sleep at the usage limit with a wake task (v0.17.0) | ✅ done |

That closes the whole approved shortlist and the first slice of the structural
plan. **A1 is done**: the 1554-line `renderer.js` is a 57-line entry point plus
21 modules under `src/renderer/modules/`, loaded as `<script type="module">`.
Worth knowing if you fork this: Chromium blocks ES modules over `file://`, but
**Electron does not** — so this needs no bundler and no build step. Re-verified on
the Electron 43 upgrade, and verified *from the packaged build*, not just from
source — inside an asar is the case that would actually have broken.

**Phase A is done (5/5)**: A1 (renderer split), A2 (widget contract, all 13/13
blocks converted), A3 (test harness), A4 (dead-code cleanup) and A5 (async
skill scan — `scanSkills()` no longer blocks the main process). What's next,
the live checks still owed and the known issues are in
[`FUTURE_PLAN.md`](FUTURE_PLAN.md); how each phase was built is in
[`docs/reference/ENGINEERING_NOTES.md`](docs/reference/ENGINEERING_NOTES.md).

### Tests

```bash
npm test        # node --test — 296 test files, ~5300 tests, a few minutes (real git worktrees), no extra dependencies
```

`node --test test/` runs the same suite on Node 21+ too (`test/index.js` is
the folder's entry and starts a fresh run over `test/**/*.test.*`), which is
the form God Mode verify commands often use.

Covers the side-effect-free modules only: context metrics, transcript-dir
encoding, tool detection, profile/project validation, port parsing, skill
categorisation, model/context-window inference, the burn-rate sampler with
its ETA arithmetic, sound-config resolution (`resolveSoundFile`, including the
keystroke variant lookup), the usage-threshold voice announcer's state
machine (`nextUsageAnnounced`), `/ask`'s catalog-context builder and response
validator (`buildCatalogContext`/`parseAskResponse` in `src/ask.js`), and the
highlight extractor's pure argv/validation helpers (`buildTrimArgs`,
`filterVideoFiles`, `parseFfmpegVersionLine` in `src/highlights.js`).

Two of them are **data** tests rather than logic tests: they assert that the
shipped `config/rates.json` and the `MODEL_WINDOWS` table actually know every
current model. Logic can be green while the tables lag a model release — that is
a real bug this project shipped (see below), and it is invisible to the fixture-based
tests around it.

### Keeping the model tables current

A new Claude model needs **two** entries, or the HUD degrades quietly:

| File | Missing entry causes |
|---|---|
| [`src/models.js`](src/models.js) → `MODEL_WINDOWS` | window falls back to 200k → context bar reads ~5× too high, and armed auto-compact fires far too early |
| [`config/rates.json`](config/rates.json) | no rate → **no cost figure at all** (deliberate: a confident wrong number is worse than none) |

This bit on 2026-07-24: `claude-opus-5` was in neither table, so Opus 5 tabs showed
`200k` and no session cost while Sonnet 5 — which was in both — worked fine. The
`npm test` data tests above now fail loudly instead.

Prices and windows go stale, which is why they live in config, not code. Use
`config/rates.local.json` (gitignored) for local overrides rather than editing the
shipped table. Note the table carries **standard** list prices — introductory
promotional pricing is deliberately not tracked, so an estimate can run high while
a promo is active.

⚠️ **Passing tests do not mean the app boots.** Nothing here launches Electron,
and `node --check` cannot catch the failure mode that has actually bricked this
app before — a name collision between `renderer.js` and `i18n.js`, back when
both were plain `<script>`s sharing one global scope. The renderer is ES modules
now, so that specific trap is gone (each module has its own scope), but a bad
import path or a missing export still fails only at runtime. Launch it by hand
before trusting a renderer change:

```bash
npx electron . --enable-logging   # pipes the renderer console to your terminal
```

A clean log means every module resolved and executed. It does **not** mean the
click handlers are wired — that still needs clicking.

The right panel lights up live: the Context Window bar reflects real `usage`
tokens from the session transcript, and Skill Tracker tiles glow when Claude runs
the matching tool (Read, Edit, Write, Shell, Grep, Glob, Web, Task — the Shell tile covers both the Bash and PowerShell tools).

A tile **sweeps left→right for as long as the tool actually runs** and flashes
once when it returns, because the transcript pairs a `tool_use` id with the
`tool_result` that closes it. The sweep loops rather than filling to a
percentage: a tool's runtime is unknowable in advance, so a progress bar would
be inventing a total. Measured over one real session, 27 of 48 tool calls
finished in under 1.5 s while a `Bash` ran 23 s — which is exactly the spread
the old fixed-duration blink could not show.

## Multi-session tabs

Run more than one `claude` at a time. Each tab owns its **own PTY process,
profile, working directory, xterm buffer and context metrics**. Background tabs
keep running and keep their scrollback — only the active pane is rendered.

- `+` opens a new tab (inherits the current profile + project).
- `×` closes one. Closing the **last** tab spawns a fresh session rather than
  leaving an empty window.
- The profile and project switchers act on the **active tab only**; the others
  are untouched.
- Each tab shows its own context `%` in its label, so a background session
  filling up is visible without switching to it.

### Two scopes — the thing to understand

| Metric | Scope | With N tabs |
|--------|-------|-------------|
| Context window (%, tokens, sparkline) | **per process** — each `claude` has its own window (1M on current models) | N independent windows, one per tab |
| 5-hour / weekly usage limits | **per account** — one shared quota | one number, drained N× faster |

So the context bar follows the active tab, while the usage gauge stays a single
global readout and is never summed per tab — it counts sessions you run outside
LunaCore too.

**The trap:** every tab can show a calm green context bar while the shared quota
burns N times faster. Per-tab metrics structurally cannot warn you about this —
only the global usage gauge can. Watch it when running several tabs.

### How a tab finds its own transcript

Claude Code stores transcripts as `~/.claude/projects/<encoded-cwd>/<session>.jsonl`
— the **directory is keyed by folder, the file by session**. Two tabs on the same
repo therefore share one directory containing two files.

LunaCore therefore **names the session itself**: every spawn mints a UUID and
starts the CLI as `claude --session-id <uuid>`. A transcript is named after its
session id, so the watcher opens `<uuid>.jsonl` directly instead of inferring
ownership. Deterministic — there is nothing left to race.

Without this the bars lie, and armed auto-compact can read another session's 90%
and inject `/compact` into the tab you're looking at.

**Fallback:** when LunaCore doesn't issue the start command — a bare-shell
profile, a hand-typed `claude`, or a `--resume` that brings its own id — there is
no UUID to pin. Those sessions fall back to the older heuristic: snapshot the
directory at startup and claim the first file created (or grown) afterwards, with
a process-wide registry stopping two watchers taking the same file. With no
candidate it reports nothing rather than a neighbour's file — a session that
hasn't exchanged anything yet really is at 0%.

Because "which transcript is this tab actually on" is a real question, the
Context Window header carries a **copy-path button** (B6). The observer sends the
file it pinned along with the metrics, so the path is per tab for free — switching
tabs restores that tab's metrics and with them *its* transcript. The button hides
itself until a file is pinned (before that there is nothing to copy) and the full
path sits in its tooltip, which is often all you wanted.

That heuristic is what used to run for *every* session, and it had a race: two
watchers poll on independent 1.5 s timers, so whichever ticked first claimed any
new transcript, no matter which tab created it. An Opus tab and a Sonnet tab
opened on one folder showed each other's numbers. Pinning by UUID removes the
guess for every session LunaCore launches itself.

## Launch profiles

The left-panel switcher restarts the PTY session under a different profile,
defined in [`config/profiles.json`](config/profiles.json):

| Field | Meaning |
|-------|---------|
| `command` | what to run in the shell (`claude`, or empty for a bare shell) |
| `args` | extra CLI arguments appended to the command |
| `env` | environment overrides for the session (e.g. `ANTHROPIC_BASE_URL` for a local LM Studio endpoint) |

Ship-safe defaults: **Claude Cloud**, **LM Studio (local)**, **bare shell**.
Drop a `config/profiles.local.json` (gitignored) to add or override profiles
by `id` without touching the committed file — handy for machine-specific keys.
Switching a profile kills the current session and starts a fresh one with the
selected environment; no extra tokens are spent. For any provider other than
Claude, build the profile in **Settings → AI providers** rather than by hand —
see [AI providers](#ai-providers).

### What LunaCore does to the spawned environment

Three fixes are applied to the inherited env before `pty.spawn`, in this order —
then your profile's `env` is merged on top, so a profile always wins:

| Step | Why |
|---|---|
| `withColorSupport()` | drops `NO_COLOR` / `FORCE_COLOR=0` and sets `TERM=xterm-256color` + `COLORTERM=truecolor`. **Claude Code sets `NO_COLOR=1`**, so launching LunaCore from a Claude Code terminal otherwise produced a completely colourless HUD — a white Claude logo instead of orange. No theme can fix that: xterm receives plain text. |
| `stripClaudeSessionMarkers()` | removes `CLAUDE_CODE*`, `CLAUDECODE`, `CLAUDE_PID` etc. A nested `claude` that sees them starts as a *child session* and **disables transcript writing** — which silently kills the context bar, sparkline, and cost HUD, since all three read the JSONL. Only the *inherited* env is stripped ([`src/sessionenv.js`](src/sessionenv.js)), so a `CLAUDE_CODE_*` key your profile sets on purpose still reaches the CLI. |
| `withClaudeOnPath()` | prepends `~/.local/bin` when `claude` lives there but is not on `PATH` (native-installer machines). |

### Local models (LM Studio) with the full harness

An LM Studio tab runs the same `claude` CLI with your whole `~/.claude` setup
(CLAUDE.md, rules, skills, agents, hooks) — nothing is trimmed. Before the tab
spawns, [`src/locallaunch.js`](src/locallaunch.js) prepares it:

- starts a loopback shim ([`src/lmstudioshim.js`](src/lmstudioshim.js)) that
  rewrites the mid-conversation `system` messages LM Studio's Anthropic
  endpoint rejects with a 400. The shim only answers requests carrying its
  random per-launch token, which the tab's `claude` sends through
  `ANTHROPIC_CUSTOM_HEADERS` — other local processes and browser pages
  cannot use it;
- maps every model tier (opus/sonnet/haiku/…) to the loaded model and sets
  `CLAUDE_CODE_MAX_CONTEXT_TOKENS` to its loaded context length;
- optionally starts without MCP servers and hides built-in CLI tools a local
  session never uses — both toggles live in Settings → AI providers.

Settings → LM Studio loads any downloaded model through the official SDK
([`src/lmstudiosdk.js`](src/lmstudiosdk.js)), including MoE expert offload,
flash attention, K/V cache type and eval batch, and unloads other models
first. The `lms` CLI is only used to start LM Studio when it is not running.

## AI providers

LunaCore's answer to "can I use a different model?" is **not** a different
client. Every provider drives the same `claude` CLI, so your CLAUDE.md, rules,
skills, agents, hooks and MCP servers come along unchanged. Only the endpoint
and the model behind it change.

**Settings (Ctrl+L) → AI providers** builds a launch profile from a template in
[`config/providers.json`](config/providers.json). No hand-editing
`profiles.local.json`:

| Wire | Templates | How it connects |
|---|---|---|
| **Direct** | Claude Cloud, LM Studio, GLM, Kimi, Kimi Code, OpenRouter, FreeLLMAPI (claude) | The provider speaks the Anthropic API itself; the profile sets `ANTHROPIC_BASE_URL` and the key. |
| **Via CCR** | Ollama, Codex, Gemini, Grok, OpenAI-compatible | Routed through a local [`claude-code-router`](https://github.com/musistudio/claude-code-router) gateway that translates the API. |
| **Native CLI** | Codex CLI, Antigravity, FreeLLMAPI (Codex / Gemini) | The tab runs the vendor's own agent CLI (`codex`, `agy`, `gemini`) instead of `claude`. You sign in with your ChatGPT / Google account inside the tab, so no key is needed. |

**Antigravity** replaces the retired Gemini CLI template. The tab runs `agy`,
Google's Antigravity CLI, signed in with your Google account (free or a Gemini
plan). `agy` keeps one sign-in per Windows user, in Windows Credential Manager,
and refreshes it itself, so you log in once. Name the profile whatever you
like in Settings → AI providers. Several profiles all use that same sign-in:
`agy` cannot keep two Google accounts apart. "Use my Luna setup" is not offered
for it.

**Free tiers.** You don't need a paid account to try these:
- **Codex CLI**: uses whatever plan your ChatGPT login has, so the free plan's
  limits apply. Upgrading the same login later needs no change here.
- **OpenRouter**: a free account key, with every model tier set to
  `openrouter/free` (a router over OpenRouter's free models). About 50 requests
  a day, or 1,000 once the account has $10 of credit. This keeps the full
  `claude` harness, but tool use on free models is less reliable.

- **FreeLLMAPI**: a local gateway ([desktop app](https://github.com/tashfeenahmed/freellmapi/releases/latest), `127.0.0.1:31415`) that
  stacks the free tiers of ~30 providers behind one key. Add provider keys on its
  **Keys** page, then paste the *Unified API key* into any of the three
  FreeLLMAPI templates. The Gemini one runs on its own LunaCore-managed Gemini
  home, so your `~/.gemini` login choice is never changed.

The Native CLI tabs don't load your Claude harness: CLAUDE.md, hooks, skills
and MCP servers are Claude-only. Context and usage metrics are Claude-only too.

**About CCR.** LunaCore detects `ccr` on `PATH` (it is never bundled), starts
the gateway when a CCR-routed tab spawns, and stops it only if LunaCore started
it — an instance you run by hand is left alone. CCR keeps its own config in its
own UI, so LunaCore never sees your real OpenAI/Gemini/xAI key: that goes into
CCR once. The only credential a CCR profile stores is a **CCR client key**,
which **Test connection** checks against the loopback gateway.

Keys you type into a profile are stored in `profiles.local.json` in plain text
(see [What LunaCore reads, writes and sends](#what-lunacore-reads-writes-and-sends)).
They never go back to the renderer, and the IPC payload is allow-listed
([`src/profileinput.js`](src/profileinput.js)), so the UI cannot redirect a
stored key to a different endpoint.

A local session's context bar uses the context length LM Studio **actually
loaded**, not the model's advertised maximum. That is the number that decides
when the model starts forgetting.

## Localhost ports tracker

The right panel lists listening TCP ports (dev servers and everything else),
scanned every few seconds via `Get-NetTCPConnection` on Windows (`lsof` on
macOS/Linux), each mapped to its owning process and PID. Per row you can open
`http://localhost:PORT` in the browser, copy the URL, or kill the process (with
a confirm). Purely local, read-only observation — no tokens spent.

The ◉ button in the section header folds away **system noise** (B5): known OS
process names, the privileged range below 1024, and the ephemeral range from
49152 up, which on Windows is nearly all RPC. A short list of well-known dev
ports (80, 443, 3000, 5173, 8080, 11434 …) always wins over the range rules — a
heuristic that hides your own web server is worse than no heuristic. The
classifier is `isSystemPort()` in [`src/ports.js`](src/ports.js) (one place,
unit-tested) and ships as a `system` flag per row; hiding is a *view* decision in
the renderer, so nothing is re-scanned when you toggle. The line under the list
always reports how many rows were folded — the filter can hide things, but never
silently. The choice persists in `config/ui.local.json` (`hideSystemPorts`,
default on).

## Per-file context weight

Each row of the Active-Files Heatmap also shows what that file cost the context
window: `≈6.7k · 2.5%`.

The number comes from the `content` string in a Read's `toolUseResult` — the
exact text the CLI placed in the window. That beats the file's size on disk in
the two cases that matter: a partial read (`offset` + `limit`) charges only the
slice actually pasted, and **a file read three times charges three times**,
which is the truth and usually the surprise.

Clicking a **changed or deleted** row opens a read-only modal with that file's
accumulated `git diff HEAD` — the diff behind those `+`/`-` numbers. It is one
local `git diff` (disk read, zero tokens, no PTY write), fetched only on the
click and path-checked to stay inside the session's own repo. Pure read-only
rows aren't clickable — there is no diff to show.

> **Only a Read counts.** A Write's `content` is what the *model* produced, so
> it was output tokens, not context weight. An Edit's result is a short
> confirmation snippet, and the `originalFile` sitting next to it is CLI
> bookkeeping the model never sees — charging that would bill a whole file for a
> one-line edit. `test/filestat.test.js` pins both.

**The `≈` is not decoration.** Every other token figure in LunaCore comes
straight from `message.usage` and is exact; the API reports usage per *message*,
never per tool result, so a per-file number cannot be. The row hovers to a
tooltip carrying the part that is not an estimate — the exact character count —
plus how many reads it took. The chars-per-token ratio (3.6 for code, 4.0 for
prose) lives in one place, `src/filestat.js`, and the estimate is computed once
in the main process; the renderer only ever sums what it is handed, so the two
halves of the HUD cannot drift into disagreeing.

The percentage is that estimate against the **real** context limit for the
active session's model, which the gauge already knows. Before a limit is known
the row prints the token figure alone rather than a percentage of a guess.

Measured on the session that built this feature: 41 files read, ≈63.6k tokens —
**23.4% of peak context**, with `uiprefs.js` (read twice) the single heaviest
file.

## MCP server health

Answers a question Claude Code does not: **which of my MCP servers am I actually
using?** Adding one is a single config line; noticing that it has been dead for
two months is not, and every configured server spends tool definitions in the
context window of every session you open.

Three layers, cheapest first ([`src/mcphealth.js`](src/mcphealth.js)):

| Layer | Source | Cost |
|---|---|---|
| **Config** | `~/.claude.json` (global + per project) and each project's `.mcp.json` | instant |
| **Usage** | mined from the session transcripts in `~/.claude/projects` | ~1 s, on request |
| **Probe** | one server spawned on click, real MCP `initialize` + `tools/list` | seconds, explicit |

Usage has to be mined because Claude Code records `skillUsage` and `pluginUsage`
in its config but **not** MCP usage — the only evidence that a server was ever
called is the call sitting in a transcript.

> A mention is not a call. Transcripts are full of server names that were never
> invoked: the tool definitions themselves, the deferred-tool listing, and
> documentation that spells the pattern out as `mcp__<server>__<tool>`. The miner
> is anchored on `"name":"mcp__…`, which only a `tool_use` block produces.
> Counting mentions instead made every server on a real machine read as "used
> today" and invented one called `<server>` — so both failures are pinned in
> [`test/mcphealth.test.js`](test/mcphealth.test.js).

Rows sort most-neglected first (never → stale → idle → fresh), and the header
line says how many of the total are earning nothing. Servers that usage finds but
config never mentions are listed too, labelled `plugin`, `connector` or
`not in config` — plugin-provided servers appear in no local config file and
would otherwise read as "not installed" while quietly costing context.

The ⟳ button on a row spawns **that one server** and handshakes it, reporting
whether it is alive, how many tools it contributes, and how long it took. It is
never automatic: probing everything means ~20 processes at once, several of which
authenticate against a network on boot. Remote (http/sse) servers say so rather
than offering a button that would measure something else.

> **Never `shell: true`.** The probe's first version used it, because a Windows
> `.cmd` shim (`npx`, `npm`, `uvx`) is the normal way MCP servers are launched
> and Node refuses to spawn one without a shell — `EINVAL`, not `ENOENT`, since
> CVE-2024-27980. But a shell turns the args array into a concatenated command
> line nobody escaped (Node's DEP0190), and those args can come from a
> `.mcp.json` inside a cloned repo. `spawnPlan()` runs the shim through
> `cmd.exe /c` with the arguments still passed as an **array**, so Node escapes
> each one: an arg of `x & echo PWNED` arrives as a single literal argv entry.

Two things it deliberately does not do. It **never writes to `~/.claude.json`** —
a bug in the HUD would break Claude Code itself, not just the panel. And it never
reads an `env` **value**: server specs are where API keys live, so only key
*names* leave the main process.

Read the verdict as evidence, not judgement. The transcripts are Claude Code's,
on this machine — a server called unused here may be busy in Codex, on your other
PC, or in sessions since cleaned up.

## Git station

One row per watched repo: branch, working-tree counts, ahead/behind, last commit
([`src/gitstation.js`](src/gitstation.js)). Rows needing attention sort to the
top — conflict, then diverged, then behind, then dirty.

> The number worth having on screen is **behind**, and after it **diverged**. A
> dirty tree you already know about; you made the mess. Two clones of one repo
> drifting apart is the failure that stays invisible until it costs an evening.

Which repos: an explicit list in `config/repos.local.json`, gitignored like every
other `config/*.local.*`. **Find repos** seeds it by walking a few usual roots
(`~/source/repos`, `~/repos`, `~/projects`, `~/dev`, `~/.local/bin`) two levels
deep, stopping at each repo rather than descending into it. Nothing is scanned on
a timer: an autodiscovered list changes under you, and a status board whose
contents move on their own is not a status board.

What it does: **read, plus fetch**. Fetch updates ahead/behind and cannot touch a
working tree, so it is safe from a panel you glance at. Pull, commit and push are
absent by design — those belong in a terminal where you can see what happened,
and this panel sits one stray click away from your afternoon. The path a fetch
runs in is checked against the configured list first; the renderer cannot name an
arbitrary directory.

A branch with no upstream reports **no upstream branch** rather than "clean":
ahead/behind are structurally unavailable there, not zero, and that is exactly
the state that hides divergence.

## To-Do, God Mode & Don't sleep

**To-Do** is a pin-board list, one per project, saved to `todo.local.json`.
Items can run to 1000 characters: Enter adds an item, Shift+Enter starts a new
line, and the input grows to about eight lines before it scrolls. Drag an item
by its handle to reorder it. The list auto-scrolls near its edges, and the
whole app still scrolls with the wheel while you hold an item.

**God Mode** builds that list unattended. *Plan packages* groups the open
to-dos into packages, and after you approve the plan, parallel workers build
them, each in its own git worktree and tab. This is the Orchestra
([`src/orchestra.js`](src/orchestra.js)), described in full under
[God Mode v2](#god-mode-v2--parallel-workers-in-worktrees) below. Each
project has its own run, and several projects can run at once
([`src/orchestraRegistry.js`](src/orchestraRegistry.js)). Starting a second
run on the same repo is refused. When one Claude account hits its limit,
workers switch to the other account. The run pauses only when every account
is limited. The old runner, which pasted to-dos one by one into a single tab
(God Mode v1), was removed in v0.20.0.

While a run has live workers, the **overnight guard**
([`src/overnight.js`](src/overnight.js)) keeps them going with nobody at the
desk. Every worker and fix-up tab joins the guard when it launches and leaves
when its tab closes. While any run is live, the guard blocks system sleep and
background throttling, so a minimized window keeps its timers. On an LM Studio
tab it also runs a 30 s watchdog. It confirms a failed probe before acting on
it. Then it wakes LM Studio and reloads the model the run was using, and the
run waits for the backend instead of spending its connection retries.

**Don't sleep** is a separate green/red chip in the terminal bar
([`src/renderer/modules/keepawake.js`](src/renderer/modules/keepawake.js)). It
runs *your own* keep-awake script, which also keeps the **screen** on. The
overnight guard does not. Point `config/keepawake.local.json` at it:

```json
{ "script": "C:\\Tools\\Keep Awake.bat" }
```

No file, no switch — it stays disabled. Switching it off, or quitting LunaCore,
kills the script's whole process tree, so Windows drops its power request
immediately.

## God Mode v2 — parallel workers in worktrees

Status: released (v0.14.0, hardened in v0.17.0); first live run 2026-10-20. Design,
decisions and status per slice: [`docs/done_docs/DONE_ORCHESTRATOR_PLAN.md`](docs/done_docs/DONE_ORCHESTRATOR_PLAN.md).
Free models and plan-only runs:
[`docs/tbc_docs/FREE_GODMODE_V2_PLAN.md`](docs/tbc_docs/FREE_GODMODE_V2_PLAN.md).

**Getting tasks in.** Every LunaCore tab gets a small local MCP server
([`src/intake.js`](src/intake.js), loopback only, one token per tab) with
`luna_todo_add` / `luna_todo_list` / `luna_todo_update`, so Claude can write
task cards (details, acceptance, files, verify command, size) straight into that
project's To-Do list. `/luna-plan` interviews you and files the cards. Settings
toggle: *To-do tools for Claude*.

**Planning.** *Plan packages* in the To-Do widget runs one headless
`claude -p --json-schema` (read-only tools, capped budget) that groups the open
to-dos into packages with dependencies, a verify command and a self-contained
prompt. The plan board shows the estimate, warnings (an uncovered to-do, two
packages touching one file) and an editable prompt per package.

**Running.** Approve starts the run — now, at a set time, or when the 5-hour
usage window resets. Up to three workers run at once; each package gets its own
git worktree (`../.luna-worktrees/<repo>/<package>`, branch `luna/<package>`)
and a normal tab whose `claude` starts by reading its brief. Dependents start
from their dependency's pushed work. Per worker, the supervisor:

- finishes it on `LUNA_DONE <id>`: commits leftovers, runs the verify command
  **itself**, pushes the branch (never `main`, never `--force`), ticks its to-dos;
- nudges a turn that ended without a marker (max 3), pastes a failed verify back
  (max 2), then marks it *stalled* with the reason;
- stalls it on a permission prompt, logging the command so the board can offer
  "Allow" for future workers (shells, interpreters, network and destructive
  commands are never suggested);
- pauses the **whole run** on a usage limit and resumes everyone after the reset;
- restarts a Sonnet worker that stalled twice once on Opus (only if workers run
  on Sonnet — the default is Opus everywhere);
- warns once when two independent workers change the same file.

Retry picks a stalled package back up; **Kill** (board button or **Ctrl+Shift+K**
inside the window) sends Esc to every worker and keeps the worktrees. The run is
saved to `orchestra.local.json`; after a restart it comes back held, with running
packages marked stalled.

**Ending.** When nothing more can happen on its own — or on *Finish run* —
the run is integrated per its mode: **PRs** via `gh` (default), **merge** into
the base branch (a separate worktree, verify after each merge, one sandboxed
headless resolver per conflict, push only if everything is green; you confirm it
in a native dialog), or **branches only**. Pushed packages' tabs close and their
worktrees are removed; stalled ones are kept and get a note on their to-dos; a
report lands in `runs/<plan>.md` plus a standalone `runs/<plan>.html` in the
config folder.

**Reports and emails.** The HTML report ([`src/reportHtml.js`](src/reportHtml.js),
shared with the weekly review) is one self-contained page with no script and
no network: a report-kind eyebrow and summary lead, section cards, zebra
tables with right-aligned number columns, tinted status pills, inline SVG
charts, light/dark, mobile and print styles. Every interpolated value is
escaped. The run email (and the Luna's Work and weekly-review emails) stays
plain text, sent with a readable HTML alternative built from that text
([`src/mailHtml.js`](src/mailHtml.js)): inline styles only, a ~680px
column, headings, lists and paragraphs, monospace only for code-like lines,
linked `https` URLs, every piece of text escaped.

### Dependencies per package

Each package worktree installs its own `node_modules` with
`npm ci --ignore-scripts` ([`src/orchestraDeps.js`](src/orchestraDeps.js));
workers never link `node_modules` to another checkout. Installs run one at
a time across every run (a shared queue). Before a worker starts and before
the post-`LUNA_DONE` verify, the folder must exist, be non-empty and hold every declared dependency. If not,
the **whole run is held** (`noNodeModules`): it is a machine problem, not the
package's. The board, the toast and a refused Resume name the real reason
(missing / empty / which package is not installed), in PL and EN.

The run repairs itself where it can:

- **Fresh install.** The recovery playbook
  ([`src/orchestraRecover.js`](src/orchestraRecover.js)) reinstalls the
  package worktree's dependencies. It checks again first and removes nothing
  when `node_modules` already passes; only one install per folder runs at a
  time, so nothing is removed under a running install.
- **No asar lock.** Recursive deletes and walks of worktrees and
  `node_modules` use Electron's `original-fs`
  ([`src/plainFs.js`](src/plainFs.js)), so
  `electron/dist/resources/default_app.asar` is never opened as an archive
  and held open for the life of the process.
- **Temp-folder fallback.** When removing the old folder still fails on a
  held file (EBUSY / EPERM), the install runs in a sibling temp folder
  (`_deps-<package>-<timestamp>`) and its entries are moved in: existing
  entries are kept, half-deleted package folders are replaced,
  `electron/dist` is never touched. The temp folder is removed and the check
  runs again.
- **Auto-Resume.** While a `noNodeModules` hold lasts, the held folders are
  checked again every 60 s ([`src/orchestraHoldWatch.js`](src/orchestraHoldWatch.js))
  and the run resumes on its own once they pass, whether they were fixed by
  that install or by hand. Kill, discard and Resume stop the timer.

You are asked only when all of that failed. If the temp-folder route could
not get around the lock either, the question says a file in `node_modules`
is locked by LunaCore: restart LunaCore, then Retry.

### Free models

The **Workers** selector (in the to-do picker and at Approve) chooses who
writes code:

- **Claude only** — the run as described above.
- **Plan with free models in mind** — Claude plans and may mark very simple
  packages `free`. A guard ([`src/orchestraHybridGuard.js`](src/orchestraHybridGuard.js))
  moves such a package to Sonnet when it lists no files or more than two,
  touches a protected path (`config/hybrid-protected.json` plus the repo's
  `.lunacore/hybrid-protected.json`) or has no verify. Free packages run on
  the *FreeLLMAPI - coding* profile. Before one joins the run it must pass
  verify and a short read-only Sonnet review of its diff; a failed review or
  a second stall hands it to Sonnet. Only the free package waits on free
  limits; after an hour with Claude packages depending on it, it goes to
  Sonnet.
- **Free only** — every worker on the free-model fallback-chain profile,
  each package on its own `luna-free/…` branch, integrated as branches only.
  An opt-in run option has Claude review each pushed `luna-free/*` branch
  (read-only) and write `REVIEW.md`.

**Plan only** runs (the Build / Plan only switch on the board) write no code.
A request is split into topics, free models write one Markdown doc per topic
under `docs/plans/<run>/`, then a critique and a `PLAN.md`. Plan workers run
locked down (read tools plus Edit/Write inside that folder only, no shell) on
`luna-plan/` branches that are never merged. **Approve plan** merges
`PLAN.md` into the base branch and turns its unchecked tasks into to-dos
tagged `plan:<slug>`; a later build run from those to-dos quotes the plan's
acceptance tests in every brief. Free gateway details (fallback chains,
limits, the substitution guard):
[`docs/reference/FREE_PROVIDERS.md`](docs/reference/FREE_PROVIDERS.md).

Settings → God Mode v2: worker model (default **Opus**, or the planner's pick),
permission mode (default **bypassPermissions** — a worktree contains a worker's
git damage, not its filesystem damage), what happens after a run, and the list
of allowed tools learned from stalls.

## Luna host + phone control

A **Luna host** is any PC (or Mac) that the phone app drives like a terminal
at home: pick a repo, chat with Claude Code live, approve tool calls, get push
notifications. The phone also shows every PC's usage limits, repo status and
God Mode runs. Design, protocol and security review:
[docs/done_docs/DONE_REMOTE_HOST_PLAN.md](docs/done_docs/DONE_REMOTE_HOST_PLAN.md).

> **This is remote code execution by design.** Whoever can sign a command owns
> the host. The gate is a passkey (Face ID) paired on the host's own screen;
> a cloud login alone can never run anything. Host mode is off unless you
> start it.

### Starting a host (`--host`)

`LunaCore --host` runs the app without the HUD window: a tray icon only
("Luna host · <machine> · default", **Pair a phone**, **Forget all phones**,
**Open log**, **Stop**). It keeps the PC awake, puts a `host` heartbeat
snapshot every 30 s (online on the phone while it is under 90 s old; it lists
the host's repos, skills, slash commands, MCP servers and live sessions), runs
signed commands from the phone (`host_commands`) and clones the synced
projects it lacks. The log is `host.log` in the app's logs folder.

- **Windows — `scripts/Luna Host.bat`** (double-click): starts the installed or
  portable `LunaCore.exe --host --make-default`. No admin rights, no Node. It
  finds the exe via `%LUNACORE_EXE%`, a `LunaCore*.exe` next to the script, or
  the per-user / per-machine install. When the HUD already runs, it switches
  into host mode instead (Stop in the tray brings the HUD back).
- **macOS — `scripts/Luna Host.command`** (double-click, in a clone of this
  repo): `git pull`, `npm ci` only when `package-lock.json` changed,
  `caffeinate`, then `npx electron . --host --make-default`. Needs git, Node,
  Claude Code and `gh auth login` once.
- **`--make-default`** writes the synced unit `host:default` = `{machine}`
  (config scope, newest wins), so the phone preselects this host. Without it
  the host only shows as online.
- **Auto-clone:** every synced project with a `remote`
  (`https://github.com/<owner>/<repo>`) missing on the host is cloned into
  `~/source/repos/<repo>` with the host's own git credentials — only for owners
  in `config/host.local.json` → `{"owners": ["Kotsur69"]}` (the default). An
  existing folder is never touched; the phone sees cloned / skipped: folder
  exists / failed: auth / failed: other.
- **First run:** the GitHub login opens in the browser, same as the HUD, then
  the pairing window opens by itself. Until both are done the tray says
  "Needs setup" and the host neither heartbeats, clones nor runs commands.

### Pairing a phone

1. On the host: a window with a QR code opens on first run, or from Settings →
   **Host mode** → **Pair a phone**, or the tray (open for 10 minutes).
2. On the phone: menu → **Pair a host** → **Scan the code**, then approve the
   new passkey with Face ID.
3. Both screens show the same 6 digits. Click **Confirm** on the host. The key
   is stored in `config/host-keys.local.json` on that host only and never read
   from the cloud again. Other digits, or none, on your phone: **Reject**.

The code holds a one-time secret that never crosses the cloud: it is renewed
while it is shown, works once and runs out after 3 minutes. The phone's request
carries an HMAC of it, so a stolen cloud session can't put a request of its own
in front of you, and the host's answer carries one too. The digits are for the
case that someone photographed the code: both sides commit to a random number
before they see the other's, so nobody can work towards your digits. Two phones
using one code are both refused.

**No camera?** Click the link under the QR code, type the host's machine name on
the phone (**Pair a host** → **No camera**) and compare the 6 digits both
screens show. Confirm **only if they match**.

Pair once per host. After that, Face ID once per 12 h signs a session key that
lives non-extractable on the phone; every command is signed with it and expires
in 2 minutes. If you host the phone app yourself, save its address in the Setup
Center: passkeys are bound to that domain.

**Forget all phones** (tray) removes every paired key at once: live phone
sessions stop being accepted immediately and every phone has to pair again.
Use it if a phone is lost.

### Phone pages

- **Repos** — one card per repo (by remote), a row per PC: branch, dirty,
  ahead / behind, last commit, last fetch; badges for "needs push", "behind",
  "dirty" and "diverged across PCs". Read-only.
- **God Mode** — the recent God Mode v2 runs of every PC (repo, "N of M
  pushed", integration state); a tap shows the packages with branch, PR link
  and stall reason. Read-only.
- **Host** — usage bars on top, the host picker (online dot, star for the
  default host), the repo picker (a synced repo the host hasn't cloned →
  **Clone**, the signed `repo.clone`), a new session (model Sonnet / Opus, mode default /
  acceptEdits / plan, optional "deny after N min", a picker that inserts
  `/skill` or `/command`), the session list of every host, and the live chat:
  streamed text, tool calls, approval cards (**Allow / Deny / Always**),
  Send, Stop, End, Resume. Everything is shown as text, never HTML.
- **Pair a host** — the pairing above.

On a Windows PC where the full HUD was switched into host mode, each phone
session also shows as a read-only tab ("Driven from phone").

### Notifications

Web Push to the installed PWA (iOS 16.4+): **approval needed**, **session
done / failed**, **host offline** (the default host's heartbeat is > 5 min
old) and **usage** at 80 % / 95 % of the 5 h and weekly limits. Turn them on
with **Enable notifications** on the Host page. The text is generic
("Approval needed on KT-PC-LLM"), never command text or code. The sender is
the Supabase Edge Function `supabase/functions/push`; its setup (secrets,
deploy, cron) is listed in the plan under H4.

## Notification hub (Ctrl+Shift+H)

Everything that waits for you, in one place: the **'!'** chip in the theme
accent in the palette bar (next to the Mission Control / Life chips) carries a badge
with the number of open **Needs you** items, and clicking it - or
**Ctrl+Shift+H** - opens a vertical drawer on the right edge. It is not a
modal: the terminal stays usable next to it, and you can drag its left edge
to resize it. Three sections:

| Section | What is in it |
|---------|---------------|
| **Needs you** | Things with one clear action: a God Mode run's "Needs you" and "Manual actions" lines, a worker waiting on an approval, a sleep / shutdown countdown, today's check-in, this week's goals, a bill due in 3 days or overdue, mails that need your call, cloud logged out or failing, Google disconnected, Gmail for report emails not connected, the Luna host needing setup. |
| **Briefs** | The weekly / daily brief (moved here from Mission Control) and "Weekly review is ready". |
| **Recent** | FYI items (a clean run, an update, the `[Mati]` manual to-do count) and what you marked done in the last 7 days. Collapsed by default. |

**Across PCs.** A God Mode run's Needs-you and Manual-action lines travel in
that PC's `godmode` cloud snapshot (capped, paths scrubbed), so a run that
finished on the work PC shows up "from <that PC>" when you launch LunaCore at
home. A run item - from this PC or another one - opens its **run summary**
(merged / pushed, Needs-you lines, manual actions, PR links); this PC's lines
also open the full local report. **Mark done is synced**: it is a `hub:done:<id>` unit in the
`config` sync scope, so dismissing an item on one PC clears it on every PC
after the next sync. What the drawer has shown is synced the same way
(`hub:seen:<id>`), so an item you saw on one PC does not auto-open the drawer
on the next. Marks are kept 30 days (500 at most); runs older than 14 days drop
to Recent.

**Settings (Ctrl+L -> Notifications -> Notification hub).**
- *Open at launch*: **only when something needs me** (default - the drawer
  opens once at startup when there are Needs-you items you have not seen),
  always, or never.
- *Toasts for new items*: one native toast per **new** Needs-you item while
  the window is not focused; clicking it opens the drawer. It also needs the
  System notifications switch above it (off by default).
- One switch per source (God Mode, countdowns, Life, mail, accounts incl. Gmail, manual
  to-dos, updates) - turn Life off if you do not use it.
- *Reset the drawer width*.
- **Synced across your PCs** while you are logged in to the cloud: open at
  launch, toasts, the source switches and the System notifications switch are
  `hub:pref:*` units in the `config` scope (newest choice wins; a fresh PC
  never overwrites a choice made elsewhere) and apply live, without a restart.
  The drawer width stays per PC. The line under the heading says which
  (*Synced across your PCs* / *This PC only*).

The hub costs no tokens: it only reads what the other modules already
produce. Item text is cleaned in main and rendered as plain text; actions are
names from a fixed list, never a URL or command from a synced row. Plan and
design notes: [`docs/tbc_docs/NOTIFICATION_HUB_PLAN.md`](docs/tbc_docs/NOTIFICATION_HUB_PLAN.md).

## Mission Control (Ctrl+Shift+M)

A full-screen overlay (also the **Mission Control** chip next to Ctrl+K /
Ctrl+L in the terminal bar) with four columns — 2×2 on narrower windows. Each
column keeps its state when you close the panel, so reopening never re-bills a
model call.

| Column | What it does | Costs tokens? |
|--------|--------------|---------------|
| **Inbox cleanup** | **Scan** reads `in:inbox` through the claude.ai Gmail connector and proposes what to trash, what to flag and what "needs your call" — a dry run that changes nothing. You tick rows and **Apply** moves only those threads to Trash (recoverable for 30 days). Real people, payment problems, security alerts and anything not matching your rules (`config/missioncontrol.json`, override in `.local.json`) are never trashed. | yes, per click |
| **Calendar** | Week list and month grid of **every calendar you ticked** in Google Calendar, read through the Calendar API after a one-time read-only OAuth consent (put your Google *Desktop app* client JSON at `config/google-oauth.local.json`, then **Connect**). Quick add: type "Trackday Tor Poznan Saturday 9-16", check the editable draft, **Add**. | agenda no; quick add yes |
| **Telemetry** | GitHub contributions this week vs your 4-week average, 8 weekly bars, a 12-week heatmap, open PRs / review requests / assigned issues (through `gh`), and the Claude weekly budget against an even-pace marker with burn rate and projected hit time. Flags late in the week: low output, unused budget, burning too fast, quiet streak. | no |
| **News** | Saved **sources** (YouTube channel, RSS, web page, GitHub repo) and **topics** (keywords searched on YouTube, GitHub, Bilibili, Hacker News — add several at once, comma separated). Click a name to scan just that one, or tick several and **Scan and summarise**: the vendored Agent-Reach fetches, one Haiku call writes a briefing plus a summary per source with the links worth opening. Needs a one-time **Set up News** (Python 3.10+). | fetch no; summary yes |

Agent-Reach ([Panniantong/Agent-Reach](https://github.com/Panniantong/Agent-Reach),
MIT) lives unchanged in [`helpers/agent-reach/`](helpers/agent-reach/) next to
LunaCore's small bridge, `lunacore_fetch.py`. v0.14.0 uses only its public,
login-free paths; X and Reddit are next in
[`docs/done_docs/DONE_MISSION_CONTROL_ROADMAP.md`](docs/done_docs/DONE_MISSION_CONTROL_ROADMAP.md).

## Action cheat-sheets

Collapsible command groups in the left panel, defined in
[`config/cheatsheets.json`](config/cheatsheets.json). Each group is a `<details>`
section with a row of buttons; clicking one injects its command straight into the
session via the Action Injector — one click, one command. Defaults cover "Review
before commit", Git, Claude session, and test/build.

Convention: a command prefixed with `!` runs as a **shell** command inside the
Claude session (e.g. `!git diff`), while an unprefixed command is typed verbatim
(slash commands like `/compact`, `/code-review`). Add a
`config/cheatsheets.local.json` (gitignored) to override groups by `title` or add
your own.

## Skill cheat-sheet

The left panel also auto-scans your Claude Code skill directories
(`~/.claude/skills`, `~/.claude/plugins`) for `SKILL.md` files, reads each one's
`name`/`description` from frontmatter, and groups them into collapsible
categories (Frontend, Backend, Data/ML, DevOps, Tests, Security, Database,
Git/Review, Docs, Other). Click a category to expand its skills; click a skill
to copy its name. Categorisation is keyword-heuristic (rough by design) and the
scan result is cached per session. Read-only, zero tokens.

With 300+ skills the list is only useful if you can narrow it, so a filter box
sits above it (B7). A query matches the **name and the description** — half of
what you remember about a skill is what it does, not its slug — and every
surviving category expands, since a list of collapsed headers is not an answer.
The counter next to the title shows `12/339` while filtering, so you can always
tell you are looking at a subset. The list is already in memory, so this is a
local re-render: no IPC, no re-scan. Escape clears the box.

## Prompt library

Action cheat-sheets handle one-liners; the prompt library handles the **multi-line
prompts you retype constantly**. Groups live in
[`config/prompts.json`](config/prompts.json), each prompt being
`{ label, text, note }` where `text` is a string *or* an array of lines (easier to
read in JSON). Clicking a prompt **pastes it without sending**, so you can append
specifics before hitting Enter; the small `⏎` button pastes and sends immediately.

Injection uses **bracketed paste mode** (`ESC[200~ … ESC[201~`) rather than a raw
write. This matters: in the Claude TUI every newline is an Enter, so a raw
multi-line write would submit at the first line and scatter the rest across
several messages. Bracketed paste tells the terminal "this is a paste, not
keystrokes" — the whole block lands in the input buffer with its line breaks
intact and nothing is sent until you say so. Drop a `config/prompts.local.json`
(gitignored) for private prompts; it overrides base groups by `title`.

## `/ask` and the highlight extractor

**`/ask`** turns the Ctrl+B filter box into a tool-recommendation prompt.
Typing `/ask <question>` and pressing Enter (`isAskCommand()`/`parseAskQuery()`
in [`src/renderer/modules/askcommand.js`](src/renderer/modules/askcommand.js))
runs one `claude -p "<question>" --model sonnet --output-format json` call
(`runAsk()` in [`src/ask.js`](src/ask.js), a 45 s default timeout), grounded in
a condensed copy of the catalog — 14 categories, 41 entries as shipped, capped
to 200 lines of 140 characters each. `--model sonnet` is explicit so the
answer never silently comes from a local model a profile's
`ANTHROPIC_BASE_URL` happens to point at. The reply is never trusted for
parsing as JSON alone: `parseAskResponse()` drops any `recommended[].id` not
actually in the catalog, runs every `suggestions[].url` through the same
`safeUrl()` gate that guards `libraries.local.json`, and coerces `capability`
onto a two-value allow-list. Each suggestion's **Add to my library** button is
wired in the UI but, as shipped, not yet connected to
`config/libraries.local.json` — a documented follow-up in
`modules/ask.js`'s own comments, not a promise this release keeps. See *Core
constraint: zero extra tokens* above for why this one call spends real tokens.

A suggestion tagged `'highlight-extractor'` gets a **Run it** button that
closes the `/ask` overlay and opens the **highlight extractor** with its
defaults (also reachable directly, from its own chip in the terminal bar). It
batch-trims the last N seconds (30 by default) off every video file in a
folder — up to 300 files, `.mp4` by default — via a system-installed
`ffmpeg`: not bundled, detected on `PATH` when the panel opens
(`detectFfmpeg()` in [`src/highlights.js`](src/highlights.js)), reported
missing with a link to the FFmpeg entry this release also added to the
libraries directory's Videos category. Trimming stream-copies
(`ffmpeg -y -sseof -<N> -i <input> -c copy <output>`) for speed, which seeks to
the nearest keyframe rather than an exact frame — the trimmed clip's first
fraction of a second can be broken, and the panel says so unconditionally, not
just on failure. `HighlightBatchJob` runs the folder sequentially, never in
parallel, streaming `file-start`/`file-done`/`file-error`/`file-cancelled`
events over `highlights:progress` so the per-file list updates live.

## Working/waiting LED

A small dot in the terminal bar: **amber and pulsing** while Claude works,
**steady green** once it's your turn, **red** when the session ends. It adds no
IPC and no new process — the signal was already in the stream you're rendering.
The TUI streams stdout continuously while it thinks and falls quiet when it wants
input, so *data = working* and *silence past 800 ms = waiting on you*. The
threshold sits deliberately above the spinner frame rate so the LED doesn't
strobe between states.

## Scratchpad

A notepad in the right panel for snippets, TODOs and fragments you want to keep
next to the session. It autosaves 500 ms after you stop typing to
`config/scratchpad.local.md` — a plain file (gitignored, 256 KB cap) rather than
`localStorage`, so you can open and grep it outside the app. **Wklej do sesji**
injects the notes through the same bracketed-paste channel as the prompt library,
without sending, so you can still add to them first.

## Command palette (Ctrl+K)

Press **Ctrl+K** (or the chip in the terminal bar) to open a fuzzy-search overlay
over everything injectable: the COMPACT action, every cheat-sheet command, every
prompt, and every scanned skill. Type to filter (subsequence match, matched
letters highlighted), `↑`/`↓` to move, `Enter` to fire, `Esc` to close. Firing
routes to the **existing** injector for that row — a command types itself into the
session, a prompt pastes (⇧`Enter` pastes *and* sends), a skill copies its name.
Pure renderer overlay: no new PTY channel, no tokens.

## Token burn-rate sparkline

Under the Context Window bar, a small SVG sparkline plots context % over time so
you can *see* the trend, not just the current number — plus a **tok/min** burn
rate and an **ETA to 85%** (the compact zone). It piggybacks on the same `usage`
samples the bar already receives (a second `metrics:context` listener), so it adds
no polling and no tokens. The dashed line marks the 85% threshold.

**The Y axis is relative, not 0–100%.** On a fixed axis a typical drift (4% → 7%)
is about one pixel in a 30-pixel box — technically correct and useless, which is
exactly how it looked. The axis now fits the samples on screen, with a **2
percentage-point minimum span** so a genuinely flat session stays flat instead of
magnifying rounding noise into a mountain range. Read the shape for the trend and
the **tok/min + ETA** text beside it for the absolute level — a steep-looking line
does not by itself mean the window is filling fast.

## Usage-limits gauge

A right-panel tile showing how much of your Claude **subscription** limits you've
burned: the **5-hour** window and the **weekly** window (plus Opus/Sonnet weekly
splits when present), each as a bar with a percentage and a "resets in …"
countdown. This is the one piece of data that is genuinely **not** in the session
transcript or stdout, so it needs an authenticated source — but it stays
**zero-token** by design.

How it stays token-safe: `src/usage.js` reads the CLI's own OAuth access token
from `~/.claude/.credentials.json` and makes a plain **GET** to
`api.anthropic.com/api/oauth/usage` — the same read-only usage endpoint the
account uses, **never** `/v1/messages`. No prompt, no model round-trip, nothing
that spends tokens or context. LunaCore never writes to the credentials file; it
just reads the token fresh on each poll, so when the `claude` CLI refreshes and
rewrites that file, LunaCore rides the refresh for free. If the token is missing
or expired the tile shows a **reauth** hint ("run `claude` to refresh it"); a 90 s
poll plus a manual ↻ button keep it current, and a live 30 s tick updates the
reset countdown between polls. Set `ENABLE_USAGE_METER = false` at the top of
[`src/main.js`](src/main.js) to disable the network call entirely (tile shows
"off"). The bars animate via `transform: scaleX(var(--usage))` — no layout thrash.

**Provider-aware, with one caveat.** Since v0.13.0 the gauge picks an adapter
from the profile's provider template ([`src/usage.js`](src/usage.js)): Claude
reads the OAuth endpoint above, GLM reads its account balance, a profile with
an `OPENAI_API_KEY` reads OpenAI's billing endpoints, and local models (LM
Studio, Ollama) report *not supported* rather than a made-up number. Kimi,
Gemini, Grok and CCR-routed profiles report *not configured*: their key was
issued by another host and is never sent to OpenAI. The caveat: the gauge
currently follows the **first profile** in your list (normally Claude Cloud),
not the active tab — so in everyday use it still shows your Claude limits.

**Every Claude account, not just `~/.claude`.** With more than one subscription
set up under *Settings → Claude accounts* (the failover list), the gauge shows a
labelled **5-hour + weekly bar pair per account**, with a dot and an *active* tag
on the account new work runs on. The failover accounts run on `claude
setup-token` tokens, and those **cannot read the usage endpoint** (403 — no
`user:profile` scope), so each account gets a separate **usage-only login**:

- **Connect usage** runs `claude auth login` with
  `CLAUDE_CONFIG_DIR=~/.claude-usage-<id>` (your browser opens — sign in to that
  account), then `claude auth status` to read back and show the email. That
  login's token is used for nothing but the read-only GET above; sessions keep
  running on the setup tokens and failover is unchanged.
- **Use main login** lets the main `~/.claude` login stand in for the account it
  belongs to (no CLI call; its read is shared with the main gauge read).
- A 401/403 marks **only that account** *reconnect* (button in Settings); the
  others keep updating. A usage login whose token expires within 10 minutes gets
  one `claude auth status` under its own config dir, then the file is re-read.
  The main `~/.claude` login is **never** refreshed by LunaCore.
- Only the folder path is stored (encrypted, in `claude-accounts.local.json`),
  never a token, and it must sit inside your home folder. Tokens never reach the
  renderer or the `usage:update` payload — the code is in
  [`src/claudeaccountusage.js`](src/claudeaccountusage.js).

The phone's usage card follows: the PC's `usage` snapshot gains one row per
account with a healthy read, while the top-level 5 h / weekly pair stays the
main read, so an older phone build still shows what it showed before.

## Layout presets & the builder

The HUD's shape is data. Each preset in [`config/layouts.json`](config/layouts.json)
is a CSS grid plus a list of which widgets live in which region, so **nine ship**,
and switching one *moves* widgets between regions rather than remounting them — a
panel carrying a live terminal keeps every running session across the switch.

| Preset | Grid | For |
|---|---|---|
| **Classic** *(default)* | `260px 1fr 280px` | The original three-column HUD: actions left, terminal centre, monitors right. |
| **Focus** | `1fr 250px` | Terminal takes the width, one narrow side rail. |
| **Monitor heavy** | `210px 1fr 380px` | Thin action column, wide right stack — for watching rather than driving. |
| **Bottom dock** | `1fr 1fr 1fr` + `270px` row | Full-width terminal over three docked panels. |
| **Left only** | `320px 1fr` | Everything on one fat left column. |
| **Cockpit** | `240px 1fr 240px` + `200px` row | Two side pillars plus a shared dock under the terminal. |
| **Ultrawide** | `240px 1fr 300px 300px` | Four columns, for 21:9 and wider. |
| **Stacked** | `1fr 260px`, three rows | Terminal on top, two decks beneath, side rail throughout. |
| **Zen** | `1fr 230px` | The least chrome that still shows context. |

Pick one from **Appearance → Layout** in the left panel.

**The builder saves what is on screen.** Rearrange panels and resize columns to
taste, type a name, and save it as your own preset; the same row will rename,
duplicate and delete it. All three are disabled for the nine that ship, so a
built-in cannot be edited out from under you. Custom presets live in
`customLayouts` in `ui.local.json` and are merged in by `loadLayouts()` **in
main**, not in the renderer: `normalizeLayout()` is the only thing that knows the
deep validation rules, and merging renderer-side would mean a second validator
that has to agree with the first forever.

Two consequences worth knowing. A saved layout records widget placement and
column widths and carries its rails over, but **not folds** — `collapsed` is
global and already survives a layout switch, so storing it would mean a saved
layout silently re-folding panels you had opened since. And a widget that a
*newer build* adds is appended to its authored region rather than vanishing, so a
preset saved today does not freeze the widget list as it stood the day you saved
it.

## Panels — folding, resizing, rearranging

**Click any panel title to fold it shut**, chevron and all; click again to open
it. The whole title row is the handle, so controls that live in a title (the
ports filter, the copy-transcript-path button) still work — a click that lands
on a real control is left alone.

**Drag the line between two columns to resize them.** Double-click that line to
put the preset back where it started, and arrow keys nudge it 16px at a time
once the handle has focus. One rule governs what is draggable, and it is what
keeps a resized HUD from breaking the next time you resize the window:

> An elastic (`fr`) track never becomes a fixed one.

So a handle beside a fixed column drags that column and lets the elastic one
absorb it; a handle between two elastic columns shifts the ratio and keeps
their sum. A boundary that offers neither — nothing elastic left in the row, or
a track the parser can't describe — gets no handle at all rather than a handle
that does something surprising. Rows aren't resizable: presets stack regions by
name, so a row border is rarely one continuous line to grab.

**Drag a panel by the `⠿` grip in its title to move it** — to another column, or
to a new spot in the same one. The other panels slide aside as you go and the
dropped one drops into the gap they opened; nothing is torn down, so a panel
carrying a live terminal keeps every running session intact across the move.
`terminal` itself has no grip — it stays where the preset puts it. Double-click a
grip to put that preset's panels back where it authored them.

All three are remembered in `ui.local.json`, per layout preset (a width — or a
position — set in `classic` means nothing in `focus`). Change a preset's columns
or its widget list in `config/layouts.json` and the saved widths/arrangement are
dropped rather than smeared across the wrong slots; a widget a newer build adds
shows up in its authored region even over an older saved arrangement. See
[`src/renderer/modules/panels.js`](src/renderer/modules/panels.js) (fold + resize)
and [`src/renderer/modules/widgetarrange.js`](src/renderer/modules/widgetarrange.js)
(move).

## Theming

The whole look is a set of CSS custom-property tokens, so a "theme" is just a
values file. **28 ship**, defined in [`config/themes.json`](config/themes.json):

| | |
|---|---|
| **Neon** | cyberpunk *(default)*, synthwave, outrun, crimson, acid |
| **Sci-fi HUD** | eva-01, tron, holo, luna |
| **Terminal** | matrix, amber-crt, blueprint |
| **Editor** | tokyo-night, dracula |
| **Calm** | sakura (Sakura Bloom), regalia |
| **Atmospheric** | aurora, magma, glacier (Deep Ocean) |
| **Quiet** | void |
| **Light** | paper, light, newsprint, eink |
| **Glass** | glass, glass-clear, glass-frost, glass-noir — window transparency (Win11 acrylic) |

The picker lists every dark theme first and groups the four light ones at the
bottom, so the list you scroll is the list you actually pick from.

`src/theme.js` loads and validates them (falling back to a built-in cyberpunk if
the file is broken, same as `profiles.js`). Pick one from the **Appearance**
section in the left panel — it applies live, rewriting the CSS tokens on
`documentElement` *and* the xterm terminal palette, no reload. A saved theme
that no longer ships falls back to `luna`. Each dark theme also paints its own
progress bars (`--bar-from` / `--bar-to` — usage, context window, telemetry),
and the **Effects strength** slider under the theme picker scales every
theme's texture overlay from 0% (none at all) to 100% (as authored).

A theme is not just a palette. The ~45-token vocabulary also covers **form**
(radii, padding, panel gap), **typography** (three font stacks, letter spacing,
whether titles are uppercased), **depth** (glow sizes, panel shadow), **motion**
(four durations, three easings) and a full-screen **texture** layer — which is
what makes `matrix` a phosphor CRT rather than green text on black, `blueprint`
a drafting grid, `newsprint` a halftone print, and costs the flat themes
nothing (`--texture: none`). The v0.10 themes lean on it hardest: `tron` is a
cyan wireframe grid with square corners and no hover lift, `eva-01` is all
2px borders and 4.5px title tracking at zero radius, `holo` runs the largest
glow in the app at 30px, `regalia` sets its titles in a serif with gold on
royal navy, and `sakura` drops the uppercasing and rounds every corner to
12-14px — the same vocabulary, aimed the opposite way.

**Every theme is contrast-tested.** `test/theme.test.js` walks all 28 and fails
the build if body or dim text drops under **4.5:1** against its own surfaces, or
if the xterm palette's foreground does against its own background — the panel
tokens and the terminal palette are separate blocks that nothing else forces to
agree. A theme can also `extend` another and restate only
what differs — `amber-crt` is `matrix` in amber, `e-ink` is `paper` with the colour taken out.

Drop a `config/themes.local.json` (gitignored) to add or override themes by
`id`. An unknown token there is dropped with a warning rather than taking the
whole theme down with it.

## Look & feel modifiers

A theme picks the look; four independent axes in the **Ctrl+L** Settings overlay
adjust it without leaving the theme. Every default is the **no-op** value, so an
install that upgrades to v0.10 renders exactly as it did before — `modifiers.js`
writes no attribute at all until you change something.

| Axis | Values | What it moves |
|---|---|---|
| **Density** | comfortable · **cozy** · compact · dense | The space and type scales together, `1.15/1.05` down to `0.72/0.9`. Not a zoom: spacing and text ride separate multipliers, so `dense` tightens the gaps harder than it shrinks the letters. |
| **Font pack** | **per theme** · mono · display · system | Overrides all three `--font-*` stacks. Bundled faces only — nothing is fetched. |
| **Glow** | **full** · reduced · off | Scales the glow sizes, `--text-glow` and the panel shadow. `off` makes a neon theme legible on a bad panel without touching its palette. |
| **Motion** | **full** · reduced · off | Scales the four durations, the list stagger, the hover lift and the press scale. |

The density axis is what v0.10 was really built for: **212 hardcoded
declarations** moved onto a space and type scale, so one multiplier reaches every
gap and every font size instead of a stylesheet's worth of exceptions. A drift
guard in `test/theme.test.js` fails the build on any px literal that reappears
in a scaled property outside `:root`.

**Motion here is a preference, not an accessibility override.** The system
`prefers-reduced-motion` setting still out-ranks it: that block is `!important`
and its selector carries `:root[data-motion]` precisely so an OS accessibility
setting cannot be overridden from inside the app.

> **Why the modifier CSS is `!important` throughout.** Theme tokens are written
> as *inline styles* on `<html>`, and a normal author rule loses to an inline
> style at any specificity — the important-author tier is the one layer of the
> cascade above it. The precedence is deliberate: `:root` defaults → theme vars
> (inline) → modifiers.

## Motion

Four things move, and each is answering a question you would otherwise have to
ask.

**Theme and density changes crossfade.** `modules/motion.js` runs them through
`document.startViewTransition()` where it exists and falls back to an instant
swap where it does not. **The terminal is opted out deliberately:** a view
transition cross-dissolves *snapshots*, and dissolving two snapshots of a canvas
mid-write is how you get a torn line frozen on screen for a third of a second.
The transition name goes on `#terminal` rather than `.xterm`, because a name has
to be unique in the document and tabs mean several `.xterm` exist at once.

**Overlays animate out, not just in.** All six close through `closeWithExit()`,
so dismissing one reads as a dismissal instead of a disappearance. The *enter*
animations were left exactly as they were.

**List rows slide.** `modules/flip.js` runs keyed FLIP across six lists, so a row
that is added, removed or reordered travels from where it was to where it now is.
It measures against **the list's own content box, not the viewport** —
`sessiontimeline` auto-scrolls to the newest turn on every render, which in
viewport coordinates reads as "every marker moved" and would faithfully animate a
slide that never happened. Two lists get none on purpose: `todo` already has
bespoke drag-reorder motion that a second system would fight for the same
transform, and `skilltracker` turned out to have no list at all — it toggles
classes on a fixed set of tiles.

**Folds close in the direction you clicked**, and a whole region can collapse to
a 44px rail of glyphs (`[data-railed]` in `panels.js`). The rail is a *view* over
the column widths and never a width itself: `layoutSizes` always holds the
unrailed columns and the 44px track is derived at apply time, so un-railing
always has something to restore.

No duration is hardcoded in JS — every one is read from live computed style,
which is what makes `motion: off` and `prefers-reduced-motion` free rather than a
second code path.

## Language (PL / EN)

An **Appearance → Language** switch flips the whole UI between Polish and English
live. Static labels carry `data-i18n` / `data-i18n-ph` / `data-i18n-title`
attributes filled from [`src/renderer/i18n.js`](src/renderer/i18n.js); dynamic
strings (LED state, token counts, burn rate, palette rows) go through `t()`.

**Your config follows the switch too.** Anything you write in `config/*.json`
that ends up on screen — cheat-sheet groups, prompt labels *and prompt bodies*,
profile and project names — can be given per language:

```jsonc
"title": "Git",                                      // plain string = same in every language
"title": { "pl": "Testy / Build", "en": "Tests / Build" },
"text":  { "pl": ["linia 1", "linia 2"],             // arrays still join with newlines,
           "en": ["line 1", "line 2"] }              // per language
```

A **plain string is language-neutral**, not "untranslated": `git status`,
`/compact` and `Cyberpunk` read the same either way, and every `*.local.json` you
wrote before this keeps working unchanged. Missing languages fall back
(requested → `pl` → `en`) rather than rendering blank. Resolution happens in the
renderer, so switching language re-renders in place — and a prompt clicked in EN
pastes the **English body**, not just an English button. Commands are never
translated. See [`src/renderer/modules/localize.js`](src/renderer/modules/localize.js).

The one thing this does not cover is the `claude` CLI output in the terminal —
that is whatever the CLI itself emits. Both the theme and language choice persist
to `config/ui.local.json` (gitignored) via `src/uiprefs.js`, so the app reopens
exactly how you left it.

## Boot sequence

A ~1.4-second themed overlay on launch: the wordmark resolves, a drifting grid
and a CRT scan sweep pass behind it, a five-line subsystem log fills in, and a
progress rule closes it out. Every colour comes from the theme tokens, so it
inherits every theme for free, and the log is translated like the rest of the
chrome.

It is decoration, and it behaves like decoration. It **never blocks**: the PTY
launches and streams underneath while it plays, and a click or any keypress
dismisses it instantly. The keypress is deliberately not consumed — it travels on
to the terminal, so skipping the animation doesn't eat the first character you
type. All the motion is CSS (`transform`/`opacity` only, no layout thrash); the
renderer just stamps `animation-delay` on the log rows and removes the node.

Turn it off under **Appearance → Boot sequence**; the choice persists to
`ui.local.json` and applies from the next launch. If your OS asks for reduced
motion, it never runs at all.

> One deliberate oddity: a small **inline** `<script>` in `index.html` force-hides
> the overlay after 4 seconds. It's there because a renderer parse error would
> otherwise leave the overlay covering the entire HUD forever — that inline timer
> is the only code that survives such a crash. LunaCore has been bricked by
> exactly that class of bug before (an i18n global colliding with `renderer.js`).

## Reduced motion

LunaCore honours the system "reduce motion" setting — and it wins over the
in-app **Motion** axis above, never the other way round. The boot sequence is skipped
entirely and the decorative pulses, blinks and glow alarms collapse to nothing.
The usage-refresh spinner is the one exemption — a loading indicator is the only
continuous motion worth keeping, because it's reporting real state.

Nothing is lost by turning motion off: every signal in the HUD carries its meaning
in **colour** — the working/waiting LED, the PTY dot, the context alarm — with
movement only ever as reinforcement.

## Sound & voice feedback

Optional UI sound cues (tab actions, theme/lang/compact toggles, keystrokes)
and short TTS voice lines, driven by a **persistent `mpv --idle` process**
controlled over its JSON IPC socket — one process absorbs mpv's ~50–150 ms
startup cost once, at app launch, instead of spawning it per event (a keystroke
sound fired at typing speed would otherwise mean 10–20 new OS processes a
second).

**Fully optional and fails silent.** If `mpv` isn't on `PATH`, LunaCore logs one
warning line (visible with `--enable-logging`) and every sound call becomes a
no-op — the HUD is otherwise identical, nothing blocks, nothing errors. Install
it with `winget install mpv-player.mpv-CI.MSVC` (Windows), `brew install mpv`
(macOS), or your distro's package manager (Linux); no config changes needed
beyond having it on `PATH`.

Config-driven, same shape as `cheatsheets.json`/`themes.json`:
[`config/sounds.json`](config/sounds.json) maps each event key to a file under
`helpers/sounds/` plus a volume, [`src/sounds.js`](src/sounds.js) resolves and
validates it (no `*.local.json` override yet — unlike themes/cheatsheets, this
config has none). That covers the cue and voice events, which play through `mpv`.

**Keystroke sound is separate** and no longer touches `mpv`: it runs through a
Web Audio engine ([`src/renderer/modules/keysynth.js`](src/renderer/modules/keysynth.js))
that slices real recordings in `assets/keysounds/` into individual ~140 ms hits
(onset-detecting RMS envelope, peak-normalized) and plays them back with
WPM-based pitch and per-press jitter — so it works even without `mpv` installed.
**7 variants** ship (Mechanical / Soft / Sci-fi / Typewriter / ATM / Secret code
/ Security code); pick one in **Appearance → Dzwiek klawiszy**, previewed
immediately on change so choosing is by ear. The agent-stdout stream keeps the
existing synth texture. Asset bytes reach the renderer over IPC
(`keysynth:read`), not `fetch()`, so the `connect-src 'none'` CSP stays intact.

**Appearance panel controls** (persisted to `ui.local.json`, live-applied with
no restart, same as theme/language): a sound on/off toggle, a volume slider,
and the 7-way keystroke-variant picker.

**Currently wired:** new tab, tab switch, tab close, theme toggle, language
toggle, compact-mode toggle, keystrokes (throttled, single-character guard so
pasted bursts and arrow-key escape sequences don't fire it), and the usage
gauge's 50%/80% threshold crossings — the only two voice lines actually
triggered today, debounced both ways (re-arms only once usage drops back under
40%, so a five-hour window that never re-crosses 50% doesn't repeat the
announcement). `welcome`/`needYou`/`done` have real generated audio waiting but
nothing calls them yet — startup greeting, approval-prompt detection and
task-complete detection are still open build-order steps; see
[`DONE_SOUNDS_IMPLEMENTATION_PLAN.md`](docs/done_docs/DONE_SOUNDS_IMPLEMENTATION_PLAN.md).

The five voice lines are real, generated via
[Edge-TTS](https://github.com/rany2/edge-tts) (`en-US-AriaNeural`,
`--rate=+5% --pitch=+15Hz`) — free, offline-scriptable, easy to regenerate with
a different voice; see [`helpers/sounds/README.md`](helpers/sounds/README.md)
for the exact command and line text. The keystroke sounds are now real sampled
recordings sliced on the fly by `keysynth.js` (see above), not the silent `.wav`
placeholders they shipped as originally.

Zero tokens, zero API calls: as noted under *Core constraint* above, this is a
third category alongside the Passive Observer / Action Injector split — it
reads nothing from the CLI and calls no network endpoint, it just plays a local
file when a UI event fires.

---

## Inspiration

- [`claude-code-templates`](https://github.com/davila7/claude-code-templates) by davila7 — command center for a rich set of skills, MCP servers, and agents.

## License

MIT © Mateusz Mazur
