# Improving Luna Core Memory — plan

> **🟡 PARTIALLY BUILT — TBC (audited 2026-11-20).**
> Moved from `docs/untouched_docs/improvingmemory.md` on 2026-11-20.
>
> | # | Section | Status (2026-11-20) | What exists vs what is still missing |
> |---|---------|---------------------|--------------------------------------|
> | 1 | Hybrid Scoring Engine (3 binary axes + deterministic penalties) | **NOT DONE** | `src/memoryextract.js` still asks Haiku for a raw 0–100 integer (live log shows severe clustering at 55–70; only 3 candidates ever scored <50 and 0 scored 90+ at capture). No 3-axis rubric, no length penalty. |
> | 2 | Memory Diff / Origin Session Transcript + `C` hotkey + Interrogate | **NOT DONE** | `src/memoryprovenance.js` parses `source` into session/run ID and log timeline, but never loads the origin transcript snippet. No `C` context drawer in `memoryinboxkeys.js`, no `[Interrogate]` button. |
> | 3 | Auto-Reject Graveyard (<50) + UI tab | **DONE (partial log scope)** | `src/memorygraveyard.js` + Graveyard tab in `memoryinbox.js` + weekly hub digest. Only stores `low usefulness` (<50) and `moved to to-do` (not duplicate-drop records with matched title), and currently has 0 low-usefulness entries because of #1. |
> | 4 | Mobile Sync (`origin_session_id` + rejection reason) | **PARTIAL** | `src/hostmemory.js` + `mobile/src/views/memory.js` ship inbox/approve/reject and log rejections to `memory-log`, but no structured `origin_session_id`, no swipe gesture, and no user-chosen rejection reason. |
> | 5 | Dynamic Confidence Decay (`+usage_boost - age_decay - contradiction - bad_result`) | **PARTIAL** | `src/memorydecay.js` decays idle confirmed memories (-10 / 7d after 30d idle → archive) and `finalScore()` weights reads (15%). Missing: positive usage boost to stored score, contradiction penalty (-20), and disputed/bad-result penalty (-30). |
> | 6 | Memory Conflict Detection & Resolution UI | **DONE (minor polish)** | `src/memoryconflict.js` + `src/memoryscan.js` + `memorybrain.js` (Keep A / Keep B / Keep both / Merge, supersedes loser). Minor gap: conflict cards don't show `source` or `last_used` inline. |
> | 7 | Memory Merge Suggestions | **DONE (minor polish)** | `findDuplicates` + `mergePair` in `src/memoryconflict.js`. Minor gaps: uses strict word Jaccard (>=0.6) instead of cached Qwen3 embeddings, and prefill concatenates `A + B` instead of an LLM-drafted canonical wording. |
> | 8 | Memory Expiry (`expires_after_days` / `expires_when`) | **NOT DONE** | No expiry frontmatter fields in `src/memoryrecord.js` or expiry prompt flow (only `digest` has hardcoded 60d search cutoff). |
> | 9 | Memory Usage Evidence & Cleanup Recommendations | **PARTIAL** | `usefulnessLine` shows final score + read count, History shows found/opened/last, `unopened` flags after 60d. Missing: inline `last_used` & manual-vs-auto badge on the card, and explicit "recommend keep / retire" guidance in review mode. |

---

1\. The Scoring Engine (Making 0-100 Reliable) [NOT DONE]

LLMs are notoriously bad at outputting consistent raw numbers (an LLM might just default to giving everything an "85"). To make your 90 / 50 / <50 thresholds work, the score needs to be a hybrid of deterministic rules and LLM evaluation.

The Base Score (0 to 100): Start at 50.

Deterministic Penalties (Subtract):

Contains hardcoded secrets/credentials (caught by your existing secret scrub): -100 (Auto-reject).

Duplicates an existing approved memory (caught by near-duplicate check): -50 (Auto-reject).

Exceeds token budget (e.g., > 150 words for a memory): -10 per 50 words (Forces the AI to be concise).

LLM Evaluation (Add/Subtract based on structured JSON output):

Instead of asking the LLM "Score this 0-100", ask it to score it across 3 binary axes:

Is it Durable? (Will this matter in 3 months, or is it a temporary fix?)

Is it Actionable? (Does it tell the AI how to do something, rather than just stating a fact?)

Is it Specific? (Is it tied to your exact tech stack, not generic programming advice?)

Award +15 points for each "Yes".

Result: A highly predictable score that perfectly maps to your 90+ (Auto-save), 50-89 (Manual), <50 (Auto-reject) pipeline.

2\. The UX: Reviewing Memories "Like Sessions" [NOT DONE]

If you want to check memories like normal sessions, the Memory Inbox UI needs to mimic a Code Review / Pull Request interface. Right now, your mobile app and HUD show the memory text. You need to add the Traceability Context.

The "Memory Diff" View (HUD \& Mobile):

When you open a memory in the 50-89 manual review tier, split the screen:

Left Pane (The Proposal): The raw text of the memory, the proposed title, and the type (e.g., "Architecture", "Bug Fix"). Include an inline editor so you can tweak it before hitting approve.

Right Pane (The Origin Session): This is the game-changer. Show a snippet of the exact God Mode transcript or terminal session where this memory was born.

Why? If the AI proposes "Always use zod for API validation," you want to instantly see why it proposed that. Did a Playtester fail because of a bad payload? Seeing the origin session lets you verify if the memory is a genuine lesson learned, or just a hallucinated assumption.

Bottom Action Bar:

\[Approve] (Saves to global/project memory).

\[Reject] (Discards).

\[Interrogate] (Spends tokens to ask the active session: "Why did you propose this specific memory?" and pipes the answer into the review UI).

3\. Handling the "Auto-Reject" Graveyard (<50 Score) [DONE — pending #1 scoring fix]

Do not just silently delete memories that score under 50. Treat them like a Trash/Bin folder in an OS.

The "Why" Log: Keep a 7-day rolling log of auto-rejected memories and why they were rejected (e.g., "Rejected: Too generic", "Rejected: Duplicate of 'Auth Middleware'").

Feedback Loop: Once a week, you can open this bin. If you see the AI constantly auto-rejecting useful things because your prompt is too strict, you can tweak the extraction prompt. If you see it auto-rejecting garbage, you know the engine is tuned perfectly.

4\. Technical Implementation Steps (Where to go in your codebase) [PARTIAL]

Based on your recent architecture, here is exactly where you should focus your next commits:

Refine src/memoryruncapture.js \& src/memoryrundigest.js:

Currently, you feed a digest of the run report to the extractor. Update the prompt here to enforce the 3-axis evaluation (Durable, Actionable, Specific) and parse the JSON to calculate the final 0-100 score.

Update src/memoryinbox.js (The HUD Review Panel):

You already have keyboard review (A to approve, R to reject, E to edit).

Next Step: Add a C (Context) hotkey. Pressing C opens a side-drawer showing the transcript snippet from memoryuse.js where the memory\_propose or capture event occurred.

Update src/hostmemory.js (Mobile Sync):

Ensure the mobile payload includes the origin\_session\_id. When the user swipes to "Reject" on their phone, the PC should log the rejection reason to the memory-log so you can audit it later.

Implement the "Auto-Reject" UI:

Add a new tab or filter in your HUD Memory panel called "Graveyard" or "Auto-Discarded". Let the user see what the AI thought about, but decided wasn't worth remembering. This builds immense trust, as the user can see the AI filtering its own noise.





2\. Memory Confidence Decay [PARTIAL]

Right now usefulness is mostly calculated at capture time. You can make it alive.

Each memory gets a dynamic confidence score:

txtfinal\_score = base\_usefulness + usage\_boost - age\_decay - contradiction\_penalty

final\_score = base\_usefulness + usage\_boost - age\_decay - contradiction\_penalty

Examples:

Memory approved by user: +10

Memory used in a session: +5

Memory not opened for 30 days: -5

Memory contradicted by newer memory: -20

Memory caused a bad result: -30

This gives you memories that slowly earn trust or lose trust.

Use case

A memory like:

“Use pnpm instead of npm in this project.”

should become stronger every time a session follows it.

A memory like:

“The settings page uses local state only.”

should decay if the codebase changes.



3\. Memory Conflict Detection [DONE — minor UI polish]

This is a big one.

If two memories disagree, flag them.

Example:

txtMemory A:

Use Zustand for global state.



Memory B:

Use React Context for all app state.

Memory A:

Use Zustand for global state.



Memory B:

Use React Context for all app state.

Instead of silently using both, Luna should say:

txt Conflict detected:

Two memories propose different state-management strategies.

Which one should remain active?

Conflict detected:

Two memories propose different state-management strategies.

Which one should remain active?

You can build a simple conflict view:

Show both memories

Show source of each

Show last time each was used

Let user pick winner

Optionally retire loser or convert it to historical note

This prevents the AI from becoming inconsistent over time.

4\. Memory Merge Suggestions [DONE — vector/LLM polish TBC]

Over time you will get similar memories.

Example:

txt1. Always run tests before committing.

2\. Run npm test before pushes.

3\. Validate changes with test suite before commit.

These 3 memories look similar:



123

These are basically the same memory.

You can build a merge flow:

txt\[ ] Merge into one canonical memory

\[ ] Keep best one

\[ ] Archive duplicates





1234

Suggested canonical memory:

txtBefore committing or pushing, run the project test suite and fix failures.



1



Memory Expiry [NOT DONE]

Some memories should not live forever.

Add expiry types:

txtexpires\_after\_days: 14

expires\_when: "feature shipped"

expires\_when: "bug fixed"

expires\_when: "migration complete"



1234

Example:

txtWhile refactoring the auth flow, avoid touching session middleware. This memory may be outdated.

It was tied to a temporary task from 21 days ago.

Keep, update, or retire?



1

That memory is useful now, but later it becomes noise.

This keeps memory storage clean.



Memory “Usage Evidence” [PARTIAL]

You already added per-memory usage counts. Make that visible.

For each memory show: Used 6 times

Last used 2 days ago

Approved manually

Score 87

txt



1234

Then in review mode: This memory has been used 6 times and never rejected.

Recommend keeping active. This memory has never been used in 45 days.

Recommend retire or archive.

txt



12

Or:

txt



12

This turns memory cleanup into data-driven decisions.

