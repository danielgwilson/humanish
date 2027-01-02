# Contract Schema Index

This page maps the shipped contracts; it does not list every command or result envelope. The
exported types, schema constants, parsers and validators in `src/` are the source of truth. A row
marked "reserved" names layering intent only: no code emits or validates it yet, so do not emit a
reserved schema.

## Purpose

This document names the core humanish contracts before more implementation
lands. It is intentionally public-safe: examples use synthetic ids, local
relative artifact paths, env var names without values, and redacted evidence
notes.

Core contracts are reusable. Adapter contracts describe a target app, CLI, or
workflow without leaking private upstream truth into core.

## Ownership Rule

| Layer   | Owns                                                                                                                                                                              | Does not own                                                                                                                          |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Core    | Schema versions, run ids, artifact layout, lifecycle events, actor/substrate status, evidence shape, review, verification, redaction, feedback mechanics, latest/history indexes. | Product routes, real customer data, private screenshots, private transcripts, credential values, target-specific acceptance language. |
| Adapter | Product routes, scenario/persona choices, app topology, env var names, network allowlists, coverage vocabulary, milestones, fixture data, target-specific proof expectations.     | Generic run bundle schema, public-safety gates, provider secret values, raw private artifacts, GitHub mutation authority.             |

## Contract Index

| Contract                          | Schema                                                                                                                                                                                                                                                                                                                                                                                                                          | Public-safe fixture                                                                 |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Run bundle                        | `humanish.run-bundle.v4` (each participant's trace in its own file, indexed by `streams[].trace`, with its per-request lists only there; a running participant's items so far in a live file indexed by `streams[].liveActor.itemsFile`, and its totals and `estimatedCost` in run.json; v3 bundles, with the lists in run.json too, v2 bundles, with running items inline, and v1 bundles, with traces inline, are still read) | `synthetic-run-bundle`                                                              |
| Adapter                           | `humanish.adapter.v1`                                                                                                                                                                                                                                                                                                                                                                                                           | `synthetic-cli-adapter`                                                             |
| Study file                        | `humanish.study.v3`                                                                                                                                                                                                                                                                                                                                                                                                             | `first-run`                                                                         |
| Persona                           | `humanish.persona.v1`                                                                                                                                                                                                                                                                                                                                                                                                           | `synthetic-maintainer`                                                              |
| Habits                            | `humanish.habits.v1` (input to `humanish personas build`; never read by a run)                                                                                                                                                                                                                                                                                                                                                  | see Persona Habits below                                                            |
| Scenario                          | `humanish.scenario.v1`                                                                                                                                                                                                                                                                                                                                                                                                          | `first-run-smoke`                                                                   |
| Actor trace                       | `humanish.actor-trace.v1`                                                                                                                                                                                                                                                                                                                                                                                                       | `synthetic-actor-trace`                                                             |
| Substrate                         | reserved (never shipped)                                                                                                                                                                                                                                                                                                                                                                                                        | none                                                                                |
| Evidence stream                   | reserved (streams live inside the run bundle)                                                                                                                                                                                                                                                                                                                                                                                   | see [`run-bundle.md`](run-bundle.md)                                                |
| Review                            | `humanish.review.v1`                                                                                                                                                                                                                                                                                                                                                                                                            | `contract-proof-review`                                                             |
| Study analysis                    | `humanish.study-analysis.v1` (prompt `study-evidence-7` adds `findings[].headline`, `findings[].experience` and `designFindings[]`; older artifacts omit them; `study-evidence-8` adds participant impressions to the instructions, with no field change)                                                                                                                                                                       | see [study analysis](study-analysis.md) and synthetic analysis fixtures in `tests/` |
| Study analysis correction         | `humanish.study-analysis-correction.v1`                                                                                                                                                                                                                                                                                                                                                                                         | see [study analysis](study-analysis.md#human-review-and-sharing)                    |
| Analysis findings view            | `humanish.analysis-findings.v1` (`review --json` field `analysis`; read-only projection of the selected analysis)                                                                                                                                                                                                                                                                                                               | see [study analysis](study-analysis.md#reading-findings)                            |
| Analysis execution receipt        | `humanish.analysis-execution.v1`                                                                                                                                                                                                                                                                                                                                                                                                | see [study analysis](study-analysis.md#durable-records)                             |
| Analysis execution start          | `humanish.analysis-execution-start.v1`                                                                                                                                                                                                                                                                                                                                                                                          | see [study analysis](study-analysis.md#durable-records)                             |
| Verification                      | `humanish.verify-result.v1`                                                                                                                                                                                                                                                                                                                                                                                                     | `five-check-verify`                                                                 |
| Policy                            | `humanish.policy.v1` (fixture-only; not engine-validated)                                                                                                                                                                                                                                                                                                                                                                       | `public-safety-policy`                                                              |
| Feedback                          | `humanish.feedback.v1`                                                                                                                                                                                                                                                                                                                                                                                                          | `public-safe-feedback`                                                              |
| Terminal cost ledger              | `humanish.terminal-cost-ledger.v1`                                                                                                                                                                                                                                                                                                                                                                                              | see Terminal Cost Ledger below                                                      |
| Terminal no-spend proof           | `humanish.terminal-no-spend-proof.v1`                                                                                                                                                                                                                                                                                                                                                                                           | see Terminal Cost Ledger below                                                      |
| Pricing (operator-editable rates) | `humanish.pricing.v1` (`src/run/pricing.ts`; dated per-model + E2B desktop rates)                                                                                                                                                                                                                                                                                                                                               | see Run Cost Summary And Estimated Actor Cost below                                 |
| Run cost summary                  | `humanish.run-cost-summary.v1` (additive `RunBundle.cost`; estimate, never a charge)                                                                                                                                                                                                                                                                                                                                            | see Run Cost Summary And Estimated Actor Cost below                                 |
| Estimated actor cost              | `humanish.actor-estimated-cost.v1` (additive `ActorTrace.estimatedCost`)                                                                                                                                                                                                                                                                                                                                                        | see Run Cost Summary And Estimated Actor Cost below                                 |
| Model settings                    | `humanish.model-settings.v1` (additive `ActorTrace.modelSettings`; the reasoning effort the request carried)                                                                                                                                                                                                                                                                                                                    | see Actor Trace below                                                               |
| Affordance use                    | `humanish.affordance-use.v1` (additive `ActorTrace.affordanceUse`; per-class counts of the routes an actor took)                                                                                                                                                                                                                                                                                                                | see Affordance Use below                                                            |
| Adapter score                     | `humanish.adapter-score.v1` (`RunBundle.adapterScore`; namespaced; route-specific acceptance semantics)                                                                                                                                                                                                                                                                                                                         | see Product-Adapter Extension Seam below                                            |
| Adapter artifact                  | `humanish.adapter-artifact.v1` (`RunBundle.adapterArtifacts[]`; namespaced; local relative proof references)                                                                                                                                                                                                                                                                                                                    | see Product-Adapter Extension Seam below                                            |
| Shared-world evidence             | `humanish.shared-world.v1` (additive `RunBundle.sharedWorld` + `RunBundle.attributionClass`; `topologyMode: sequential \| concurrent`)                                                                                                                                                                                                                                                                                          | see Shared-World Evidence below                                                     |
| Remote run record                 | `humanish.remote-run.v1` (`remote.json` in a remote run's directory: where it executes and whether its evidence is still on its runner)                                                                                                                                                                                                                                                                                         | see Remote Run Record below                                                         |
| Comms thread                      | `humanish.comms-thread.v1` (off-app email/SMS the app sent, captured; a `kind: log` run-dir artifact of digests only: from/to/subject/link digests + one OTP count, never raw)                                                                                                                                                                                                                                                  | see `comms` under Study File                                                        |
| Serve result                      | `humanish.serve-result.v1` (`src/observer/serve.ts` is authoritative)                                                                                                                                                                                                                                                                                                                                                           | none (command result envelope; see Serve Result below)                              |
| Serve control plane               | reserved (`/_humanish/api/*` answers `501` `HUMANISH_SERVE_CONTROL_PLANE_DISABLED` in v1)                                                                                                                                                                                                                                                                                                                                       | none                                                                                |

## Study File

Schema: `humanish.study.v3`. `src/study/config.ts` parses a v3 document into `StudyConfig`
(`src/study/types.ts`), which has the file's keys; `src/study/parse/front.ts` checks the route and
the forms of `participants`, `surfaces` and `caps` it takes. humanish refuses a `humanish.lab.v2`
file with `HUMANISH_STUDY_V2_UNSUPPORTED`, whose message names `humanish migrate <path>`; migrate
converts the file to v3.

The parsed config is the file with defaults filled: a `participants` entry with a `count` expanded
into its participants, `comms.email.recipients` and a shared world's `execution.concurrency`
filled, `kind: real` added beside an email `connection`, and a local browser study's model,
effort, timeout and resolution. `humanish study show --json` prints that config, and `parseStudy`
reads it back to the same config. Before 0.111.0, `StudyConfig` had the `humanish.lab.v2` keys
(`actors`, `execution.caps`, the `scenario` object, `subject.topology`); the 0.111.0 release notes
map each one to its v3 key.

A study declares its route and composes code primitives; it is not a hardcoded kind. The
top-level keys:

| Key                                                               | Meaning                                                                                                                                                                                                            |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `schema`, `id`, `title`, `description`                            | the document's identity                                                                                                                                                                                            |
| `route`                                                           | required: `preview`, `computer-use`, `shared-world`, `terminal` or `scripted`                                                                                                                                      |
| `mode`                                                            | `dry-run` (the default) or `live`                                                                                                                                                                                  |
| `actor`                                                           | who drives it, one object: `type`, `model`, `provider`, `localAgent`, `persona`, `mission`, `typing`, `tasks`, `maxOutputTokens`, `maxWaitMs`, `idleWaitMs`, `reasoningEffort`, `serviceTier`, `stopWhen`, `dwell` |
| `participants`                                                    | a count, a homogeneous `{ count, instruction }`, or a list of entries (below)                                                                                                                                      |
| `surfaces`                                                        | scripted only: `[desktop]` or `[desktop, mobile]`                                                                                                                                                                  |
| `caps`                                                            | the route's budget (below)                                                                                                                                                                                         |
| `scenario`                                                        | scripted only: a committed scenario id or path                                                                                                                                                                     |
| `subject`, `execution`, `policies`, `review`, `defaults`, `comms` | as below                                                                                                                                                                                                           |

The parser reads only the declared route's keys. A key that route never reads is an error that
names the route, such as "route: computer-use does not read scenario. Remove it.", and an
unknown key is an error that lists the known ones; both are `HUMANISH_STUDY_INVALID`.

`participants` takes the forms its route accepts:

| Route          | Forms                                                                          | Default        |
| -------------- | ------------------------------------------------------------------------------ | -------------- |
| `preview`      | a count                                                                        | 4              |
| `computer-use` | a count, a homogeneous object, or a list (a `local-app` subject takes no list) | 1              |
| `shared-world` | a list of at least two entries                                                 | none: required |
| `scripted`     | none; `surfaces` instead                                                       |                |
| `terminal`     | none; one agent                                                                |                |

`caps` keeps each route's meaning, and a route refuses the keys it does not read:
`computer-use` and `shared-world` read `maxUsd` and `maxTotalUsd`; `terminal` reads `maxUsd`,
`maxJobs` and `maxMinutes`; `preview` and `scripted` take no `caps`.

`humanish migrate` maps a v2 file as follows: `actors[0]` is `actor`; `lanes` is the `participants` list; a
`roster` group is an entry with `count`; `count` is the count; `count` with `laneFocus` is the
homogeneous object; `execution.caps` (computer-use, shared-world) or `scenario.caps`
(terminal) is `caps`; `scenario.mode` is `mode`; `scenario.ref` is `scenario`; and
`subject.topology: shared-world` is `route: shared-world`. A key the v2 inert-field table
marks inert for the route is not in v3.

The rest of this section names keys by their v3 spelling:

- `subject`: what the run acts on: `this-repo`, `clone` (owner/repo slugs,
  optional in-sandbox `serve` + env var names + `state`), `local-tree` (the
  operator's own working tree, packed on the host and provisioned in-sandbox
  in place of a clone; see below), `app-url`
  (loopback unless `policies.allowPublicTargets` declares an owned deployment),
  `local-app` (an already-running local dev server driven in-process via a
  custom `ComputerUseExecutor`, no clone and no E2B desktop, always loopback),
  `terminal-product` (a CLI/product a real autonomous terminal agent studies
  from public surfaces only; see below), or `desktop-cli` (a computer-use
  participant using a CLI in a terminal on a hosted desktop). A
  `local-app` subject pairs a computer-use actor with `execution.target: local`
  (or absent) and is library-assisted: the caller supplies
  `RunStudyOptions.inProcess.executor` + `createProvider`; with neither the engine fails
  closed (`HUMANISH_COMPUTER_USE_LOCAL_APP_NO_EXECUTOR`), never a desktop attempt. See
  [`docs/architecture/state-driven-executor.md`](../architecture/state-driven-executor.md);
- `subject.localTree` (`local-tree` subjects, computer-use route): pack/upload
  knobs for the packed working tree: `exclude[]` (extra archive excludes on
  top of the always-on denylist; entries match as a repo-relative path
  prefix or an exact basename, absolute paths and glob syntax are rejected
  at parse time, and leading `./` / trailing `/` are normalized), `keep`
  (preserve the sandbox on a failed participant for debugging, mirroring
  `subject.clone.keep`; a kept local-tree sandbox holds the packed working
  tree, including any file that survived the denylist), and
  `maxArchiveBytes` (upload size cap override; default 256 MiB). Routing requires `execution.target: e2b-desktop` and a
  computer-use actor; `subject.serve`/`env`/`state` apply exactly as they do
  on the clone route (identical install/build/start/state semantics). The
  packed root is the study resolution cwd; there is no path field, by design
  (an absolute path in a study file would be a machine-specific,
  unshareable, leak-prone artifact). Enumeration is git-aware when the root
  is a git work tree (`git ls-files --cached --others --exclude-standard`,
  honoring `.gitignore`) or a denylist-only recursive walk otherwise; an
  always-on denylist (`.git`, `node_modules`, `.humanish`, `.env*`, key/cert
  file patterns, and common credential-shaped names; the authoritative lists
  are `LOCAL_TREE_DENYLIST_PATH_SEGMENTS` and `LOCAL_TREE_DENYLIST_BASENAME_PATTERNS` in
  `src/subject/local-tree-archive.ts`)
  applies in both modes and is not overridable. The denylist matches names,
  not contents; a secret in a file it does not name packs like any other
  file, so review the pack summary line and use `localTree.exclude`. The study packs
  once per run and uploads the identical archive to every fan-out participant. The
  in-sandbox commit refresh clone subjects use is skipped: `.git` is never
  uploaded, so identity comes from the host-side archive digest instead. See
  [`docs/history/goals/local-tree-subject/goal.md`](https://github.com/danielgwilson/humanish/blob/main/docs/history/goals/local-tree-subject/goal.md);
- `subject.product` (terminal-product subjects): the product the agent studies.
  `product.name` is a public-safe token (committed fixtures use a neutral mock
  name); `product.publicSurfaces[]` is the list of http(s) URLs (docs, llms.txt,
  skill manifest) that are the only world the agent sees. The study does not
  clone/provision the product, so its provenance is recorded
  unpinned. `serve`/`clone`/`state`/`repos`/`appUrl` are rejected on a
  terminal-product subject (a field that cannot act on the route is a parse
  error, not silently dropped). See
  [`docs/architecture/terminal-product-route.md`](../architecture/terminal-product-route.md);
- `subject.state` (clone or local-tree subjects, computer-use route): the
  subject's state story. `state.seed[]` declares ordered, bounded
  seed/migration/fixture steps (`{ name, command, when: before-build |
  before-start | after-ready, timeoutMs }`) executed in-sandbox around the
  serve sequence; `state.external[]` declares env var names (each must also
  appear in `subject.env`) pointing at state the study does not control,
  recorded as unpinned in provenance. Commands persist in evidence as
  sha256-16 digests only, never as text;
- `actor`: who drives it. On the computer-use, shared-world, scripted and
  terminal routes, `actor.type` is a real dispatch key resolved against the
  actor registry. On the preview route it remains a descriptive label (e.g.
  `synthetic-persona`). The
  `codex-exec` descriptor's direct `runSession` member is a fail-closed
  compatibility entry, not the live runner; the terminal route
  owns the live sandbox, auth, cap, evidence, and cleanup lifecycle.
  A `participants` count is the preview route's participant count (simCount),
  and on the computer-use **E2B** route the homogeneous fan-out count (N
  identical participants, each its own E2B desktop: separate worlds, at most 100).
  The scripted route's `surfaces` is its surface list (`[desktop]`, the default,
  or `[desktop, mobile]`). The in-process/local-app computer-use route stays
  single participant (no E2B to fan out);
- a `participants` list (computer-use E2B route): a differentiated fan-out,
  each entry `{ id?, actorType?, surface?, caseGroup?, persona?, device?,
  instruction?, target?, entry?, host?, reasoningEffort?, stopWhen?, dwell? }` becoming one independent E2B desktop (or, on the
  shared-world routes, one participant against the shared plane). `actorType`,
  `surface`, and `caseGroup` are adapter-owned public-safe labels for grouping
  simulated users; they are not core enums, and `actorType` is deliberately
  separate from the execution dispatch key `actor.type`. A list sets the count,
  so `--count` does not apply to it, and each entry's `instruction` is the steer;
  an entry's `device` is XOR with a raw `execution.desktop.resolution`. Participant ids
  default `lane-01`..`lane-NN` (`role-01`..`role-NN` for shared-world participants), must be unique, and name per-participant evidence paths
  (`actors/<streamId>.json`, `screenshots/<laneId>/`). At most 100 participants, on the
  shared-world route too. The other
  routes refuse a list (table above). `subject.clone.fanout` is rejected on the
  computer-use, shared-world and scripted routes (declare fan-out with
  `participants`). No current route reads `clone.fanout`;
- `participants[].target` (app-url × computer-use E2B route only): an
  absolute browser URL that participant opens instead of `subject.appUrl`. This is the
  setup-produced-target handoff for crawler/swarm studies: an adapter may start any
  topology it needs, then declare exactly which target each actor should drive.
  If any participant declares `target`, every entry in the list must declare one.
  Public/non-loopback targets still require `policies.allowPublicTargets: true`.
  `target` is mutually exclusive with `entry`: `target` is an absolute app-url
  browser target; `entry` is a shared-world participant's same-origin path;
- `participants[].files` (computer-use on `execution.target: e2b-desktop` only):
  1 to 20 `{ from, as }` entries, each a file copied onto that participant's desktop
  before its session starts. `from` is relative to the folder that holds the study file
  (`cwd` for a library config); `as` is relative to the desktop user's home folder.
  The parser refuses an absolute path, a `.`, `..` or empty part, a backslash, an `as`
  that starts with `~`, lands in `subject/` or on a name starting with `.humanish`, looks
  like a secret, a local path or encoded text, repeats another `as` or is its folder,
  and a `from` the local-tree denylist names in any case (`isLocalTreeDenylisted` in
  `src/subject/local-tree-archive.ts`). The route also refuses an `as` that holds a
  value from the run's environment, such as a key. The route reads each distinct `from` once, before
  any sandbox and on dry runs too, with `readContainedRegularFile`: a missing file, a
  folder, a symbolic or hard link, a path out of the folder, a file above 10 MiB, more
  than 25 MiB for one participant or 100 MiB of distinct files for the study is
  refused with `HUMANISH_COMPUTER_USE_DESKTOP_FILES_INVALID` (`readDesktopFiles` in
  `src/study/desktop-files.ts`). Each file
  is written with the E2B SDK's `files.write` and its `files.getInfo` size must match, or
  the participant fails before its first turn. The stream records `desktopFiles`
  ([run-bundle.md](run-bundle.md#desktop-files)). Other routes refuse the field;
- a `participants` entry with `count: n` (computer-use E2B route): a group of
  repeated participants. It needs an `id` and the parser expands it to
  `<id>-01` … `<id>-NN`, even when n is 1, before the engine runs (`viewer-01`,
  `viewer-02`, ...), so the runtime and run bundle keep one normalized participant
  shape. Ids are checked for collisions after expansion;
- `participants[].startAfterMs` (computer-use and shared-world): when the participant
  starts, in whole milliseconds after the run starts its participants, from 0 to 86,400,000
  (24 hours). A `count` group's `startEveryMs` gives member k the start
  `startAfterMs + (k - 1) * startEveryMs`, expanded at parse time like the ids. Refused: an
  interval without `count`, a member past 24 hours, a start on a study of one participant, and a
  later start for the external-public `host`. Participants start in order of their starts, each
  at its time or when a slot frees under `execution.concurrency` and the E2B plan's limit,
  whichever is later (`runOnSchedule` in `src/study/arrivals.ts`). Each participant's desktop is
  created when it starts. The plan (`arrivals`, `planArrivals`) reports the first and last start
  and the most participants at once with every session at its full budget, and the provisioned
  shared world's subject sandbox serves until the last session can end, which the plan checks
  against the sandbox ceiling. A rerun starts its selected participants together;
- `participants[].endAfterMs` and `windDownMs` (computer-use only): when the participant's
  session ends, in whole milliseconds on the `startAfterMs` clock and after its start, and how
  long before that each turn tells it the end time and the minutes left (default a quarter of
  the window, at most 600,000; `participantSchedule` in `src/study/arrivals.ts`).
  Refused: an end at or before the start, a `windDownMs` without `endAfterMs`, an end on
  `shared-world`, and a window whose sandbox deadline passes the sandbox ceiling. The
  participant's session budget is its window plus 5 minutes (`participantSession` in
  `src/study/arrivals.ts`) in place of `execution.timeoutMs`, and its sandbox deadline adds the
  route's headroom to that. At the end the loop requests the closing report (`debrief.trigger:
  scheduled_end`) and the session ends `goal_satisfied` with `stopCause: scheduled_end`. The
  outcome an accepted report declares, its `outcome` field or the first line of its summary that
  is not a `>` blockquote, is the trace's `declaredOutcome`. The blocker rule reads a declared
  `reached` or `blocked` before the summary, and after a declared `not_reached` it reads the
  summary. A participant that passes without declaring `reached` counts in the review's
  `participants.ranUntilEnd`, and its completion labels say it ran until its scheduled end. Before
  the end, a turn that requests no action does not end the session: the trace records a
  `participant ended before its scheduled end` notice, the next request says the time left, and
  the turn counts toward the idle backstop. Before the end, a turn that only waits or takes
  screenshots counts toward neither backstop streak (`advanceBackstop`'s `waitingIsTheTask`). A
  watch that reaches the end stops there with no further look, and a backstop streak that trips on
  a turn reaching the end gives way to the end. The plan entry carries `endAfterMs`, and `study
  check` prints a `windows` row;
- `participants[].maxSessionMs` (computer-use only, also on `count:` groups): the longest the
  participant's session lasts, in whole milliseconds from 1 to 86,400,000, counted from the start
  of its own session. `windDownMs` applies to it as to `endAfterMs`. Refused: a value outside that
  range, `maxSessionMs` beside `endAfterMs` on one participant, `maxSessionMs` on `shared-world`,
  and a cap whose sandbox deadline passes the sandbox ceiling. The session budget is the cap plus
  5 minutes (`participantSessionMs`) in place of `execution.timeoutMs`, and the schedule holds the
  participant's slot that long. The route reads the cap's end when the session starts
  (`participantEnd` in `src/study/arrivals.ts`, `participantClock` in
  `src/routes/computer-use/participant-model.ts`) and passes it to the loop as
  `clock.end` with `kind: session_cap`. The participant may end its session before the cap, and
  its waiting turns count toward the backstops. At the cap the loop requests the closing report
  (`debrief.trigger: session_cap`) and the session ends `goal_satisfied` with
  `stopCause: session_cap`, its report's declared outcome read as at a scheduled end. The plan
  entry carries `maxSessionMs`, and the plan line shows
  `cap=<duration>`;
- `participants[].idleWaitMs` (computer-use and shared-world, also on `count:` groups): this
  participant's `actor.idleWaitMs`, in the same range and refused above an explicit
  `actor.maxWaitMs` (`waitLimitValidationReason`): how long its wait with no duration lasts in a
  turn that only waits, and how often the loop looks at its screen while it watches such a turn.
  Its trace records it in `waitSettings`;
- `actor.clock.timeZone` (computer-use and shared-world): a tz database time zone name, such as `Europe/London`. Each turn's context hint carries
  the local time in it, and a scheduled end or session cap is given in it (UTC without it). On a hosted desktop the
  participant's browser launches with `TZ` set to it (`openParticipantSurface` in
  `src/routes/computer-use/e2b-desktop/start.ts`). `parseClock` in `src/study/parse/clock.ts` refuses a name Intl does not know, a
  UTC offset and a case variant of Intl's spelling, which Chrome's ICU reads as UTC or `Etc/Unknown`. The computer-use planner
  refuses a zone on the local runtime and the in-process route with `HUMANISH_COMPUTER_USE_TIME_ZONE_UNSUPPORTED`;
- `participants[].clock.timeZone` (computer-use and shared-world, also on `count:` groups): this participant's `actor.clock`,
  with the same rule. The plan's `limits.timeZone` is the participant's zone, else the actor's. `study check` prints a
  `time zones` row, and each participant's stream in `run.json` records `timeZone`;
- `execution.concurrency` (computer-use E2B routes, including shared-world): a
  cap on participants in flight at once. When omitted, every participant runs
  simultaneously: both routes resolve it when they plan, from the final participant count
  after any `--count` override. On hosted desktops the plan runs at most
  `HUMANISH_E2B_MAX_CONCURRENT_SANDBOXES` sandboxes at once (20 when unset; a provisioned
  shared world's app sandbox counts against it), so a larger roster runs in waves and the plan
  records a warning naming the setting. A declared value above that limit is refused at plan
  time, unless `HUMANISH_CUA_MAX_CONCURRENCY` lowers it first; the limit then lowers what is
  left as it does an undeclared default. Total sessions and spend are identical either way; only
  wall-clock and simultaneity differ. Declaring a value below the participant count runs participants in
  waves and emits a warning saying so, because a green waved run is otherwise
  indistinguishable from the all-live run the author meant. Shared-world studies
  need at least 2 (the host and a follower are live together); `concurrency: 1`
  there is refused at parse, since the sequential turn-taking route was removed
  in 0.106.0. The env override
  `HUMANISH_CUA_MAX_CONCURRENCY` may only lower the effective bound, never
  raise concurrent paid desktops. The plan applies it before the E2B limit, on every
  computer-use desktop and on shared-world, so the schedule, `study check` and the late-start
  warnings use the lowered count; the plan records a warning and, on computer-use,
  `envLoweredConcurrencyFrom`. When the E2B limit lowers the count further, the plan records
  the E2B limit's warning instead. A shared world refuses a value under 2. Inert
  (warned) on other routes.
  `execution.timeoutMs` is the per-participant session budget on this route (semantics
  change: it was the single-session budget pre-fan-out); there is no run-level
  wall clock. `policies.allowPublicTargets` cannot combine with N>1 against one
  implicit public `subject.appUrl` (ambiguous shared-world-ish topology); it may
  combine with N>1 only when every `participants` entry declares `target`, or when
  the study declares `route: shared-world`. That
  routes N>1 against one public target to the external-public shared-world plane
  (see Shared-World Evidence below), not separate worlds;
- `subject.publicTarget: { owner, authorized: true }` (external-public shared-world
  route only): the operator's required ownership attestation when a real public
  deployment (`source: app-url` + `route: shared-world` + `allowPublicTargets` +
  `concurrency > 1`) is used directly as the shared plane. The harness neither
  provisions nor exposes the target, so it cannot attest synthetic data; the operator
  must attest they own/operate it. Author-trust (unverifiable); rejected on non-app-url
  subjects and inert (warned) on other app-url routes. `participants[].host: true` marks the single designated host participant there;
- `subject.appUrl`: a loopback http(s) URL a computer-use actor drives, or (on the
  external-public shared-world route) the non-loopback public deployment used as the
  shared plane (with `publicTarget` + `allowPublicTargets`);
- `execution`: where it runs (`local`, `local-cdp`, `e2b-desktop`, `e2b-terminal`, `modal-desktop` or
  `modal-terminal`), plus desktop device/resolution and timeouts. app-url subjects pair
  `e2b-desktop`, `modal-desktop`, `local` or `local-cdp` with a computer-use actor, or `local` (or absent) with a
  scripted-browser actor; terminal-product subjects pair `e2b-terminal` or `modal-terminal` (or absent → `e2b-terminal`)
  with a registered terminal actor. clone and local-tree subjects require an
  explicit `e2b-desktop`: any other target, or none, fails to parse, and the
  computer-use and scripted-browser routes refuse it when a library caller skips
  the parser. `local-cdp` drives local Chrome or Chromium over CDP through bundled
  `playwright-core` with isolated ephemeral profiles, non-webdriver launch flags, paced human input
  by default, native DOM `stopWhen` probes, and mobile viewport emulation. After a click, key,
  scroll or other input it waits for what is in view to stop moving, for at most 1 second, so the
  next screenshot shows a sheet or menu where it comes to rest. It misses motion inside an iframe, a
  closed shadow root or a canvas, script-driven motion of an element that ignores pointer events,
  and motion that has not started about 80 ms after the input;
- `execution.desktop.template` (e2b-desktop computer-use and clone scripted-browser routes): a custom E2B
  desktop template (image) name or ID the run launches on, for a subject that
  needs runtimes the stock `desktop` image lacks (e.g. node/bun/a local Postgres
  baked into an adopter-maintained image). Any non-empty string is a valid
  name/id (no allowlist); a blank/whitespace value is rejected, and so is one that
  verify would flag as a secret or local path, as written or encoded. Threaded to the
  SDK's `Sandbox.create(template, opts)` on every desktop-creating route (the
  single-participant and fan-out cua participants, and the shared-world subject and every actor
  sandbox); when absent the call
  stays the byte-stable `Sandbox.create(opts)` default (the stock template). The
  template actually used is recorded in the run bundle as `desktopTemplate`
  (public-safe, since a template name is not a secret). Inert (warned) on every route
  that creates no desktop, incl. the in-process `local-app` cua route, so it is
  never silently ignored. Custom images need the
  Desktop SDK's `xdotool` input support, `mktemp`, and the `C.UTF-8` locale:
  every typed text is written to a private 0600 file and typed with
  `LC_ALL=C.UTF-8 xdotool type --file` in one attempt. Without that locale a
  type action with non-ASCII text fails with `text-command`; a dry-run does not
  inspect the image's installed tools;
- `execution.desktop.browser` (e2b-desktop computer-use/fan-out routes, plus
  shared-world participants): optional browser family
  preference: `default`, `chrome`, `chromium`, or `firefox`. Absent/default
  preserves the historical desktop opener behavior. A concrete value means
  launch that browser or fail closed; when configured, the bundle records
  `desktopBrowser` with the requested value and the resolved in-sandbox command;
  `streams[].desktopGeometry.fidelity` (tier `mobile-emulated`, request, CDP methods applied,
  and the page's own read-back) only when `execution.desktop.fidelity.mobileEmulation` was set
  when known. Inert (warned) where this route-specific browser launcher is not
  used;
- `execution.terminal` + `execution.runtimeAuth` (terminal-product route):
  `terminal.transport` is `exec-stream`: captured non-interactive exec output
  (stdin disabled); `pty` is rejected because labeling captured exec output as
  an interactive PTY would overstate the mechanism (a duplex PTY
  transport does not ship). `terminal.stdin` defaults to `disabled`
  (`sent`/assisted input is rejected until the interventions ledger + a
  non-comparable marker exist). `runtimeAuth` (`openai-egress`, the default, or `openai-env`)
  declares the agent's runtime-auth channel, recorded as names only. On a live run, the engine
  resolves the registered terminal descriptor and requires
  `keyPlacement: in-sandbox-command-scoped` before creating a sandbox. With `openai-env`
  the key is passed only to the agent command, never to `Sandbox.create` or
  metadata; with `openai-egress` it stays in the host-side E2B header transform
  set at sandbox creation, and the agent gets a placeholder. A dry-run neither
  reads nor injects it;
- `execution.terminal.doNotTrack`: boolean, default `true`. Terminal participant and product
  setup commands receive `DO_NOT_TRACK=1`. Set `false` to leave that variable unset when
  studying the product's telemetry behavior. Non-boolean values are refused at parse.
  The resolved boolean is `doNotTrack` in `humanish.actor-runtime.v1`: `actor.json`,
  `streams[].actor.runtime` in `run.json`, and `runtime` in `terminal-ledgers.json` for live
  runs; the JSON message of the `terminal-lab.runtime.declared` event for dry runs.
  Older bundles omit this field. It records the command environment policy, not whether
  the studied CLI honored it;
- `mode`: `dry-run` (a synthetic bundle, no spend; the default) or `live`. On the
  scripted route `live` gates real browser actuation against the declared app.
  Provider spend stays $0 there by mechanism (no model runs);
- `scenario` (scripted route, required): a committed scenario id or path
  (`humanish/scenarios/<id>.yaml` or a repo path) whose `browser.steps` are what
  the actor executes, digest-pinned into bundle provenance. Every other route
  refuses it;
- `caps` on the terminal route: `{ maxUsd, maxJobs, maxMinutes }`,
  all non-negative numbers (0 = no-spend, the default). This budget bounds the
  in-sandbox live key by mechanism: the live key is never exercised without a
  fail-closed cap in force. `maxMinutes` is the
  wall-clock kill; `maxUsd`/`maxJobs` are enforced fail-closed against the cost
  ledger after the session (a run whose known spend exceeds the cap fails closed,
  `HUMANISH_TERMINAL_CAPS_EXCEEDED`). Core prices the Codex participant's tokens as an
  estimate that the cap does not count, and measures no product, media or payment spend, so no
  line can trip a positive `maxUsd`: a live run refuses `maxUsd > 0` before creating a sandbox
  (`HUMANISH_TERMINAL_UNPRICED_CAP`). A terminal `maxUsd` cap has no adopter cost source
  until [issue 347](https://github.com/danielgwilson/humanish/issues/347) lands;
  `StudyDeps.costProbe` is a test seam. The sandbox's server-side timeout is the steps before the
  codex command (Node bootstrap, runtime version check, and product setup when
  `subject.product.install` is declared) plus `maxMinutes` plus a 5-minute
  teardown buffer; a live run refuses a `maxMinutes` that would take it past
  E2B's one-hour limit (`HUMANISH_TERMINAL_CAPS_INVALID`). The no-spend proof is derived from that real ledger, never asserted (see
  Terminal Cost Ledger And No-Spend Proof). `maxTotalUsd` is refused on the
  terminal route;
- `policies`: `redactRepos`, `redactScreenshots`, `allowPublicTargets`,
  `mediaPermission` (`prompt` | `granted`), and the
  terminal-product credential-boundary booleans `allowPrivateRepoAccess`,
  `allowProviderCredentials`, `allowPaymentCredentials`, `allowGitHubMutation`
  (all default false, deny-by-default; only the runtime LLM key enters, and
  only command-scoped). The scripted-browser route is loopback-only and rejects
  `redactScreenshots: true` (blur unimplemented there) and
  `allowPublicTargets: true` fail-closed rather than ignoring them.
- `comms` (hosted on the clone/local-tree computer-use route and the
  shared-world getHost plane, or connected to an external catch on
  app-url/operator-provided subjects): off-app
  email the app itself sends, made a persona-driven testable surface. Study
  configuration rejects `comms.sms` and unknown channel names; message-bus SMS
  types do not imply a supported SMS execution route. SMTP capture is supported
  on provisioned routes with separate worlds and rejected for shared-world studies.
  `comms.email` = `{ kind: fake, injectEnv?, port?, smtp?, recipients?, linkOrigin?, external? }`.
  `injectEnv` is the adopter-named env var the app reads for its email-API base
  URL (e.g. `RESEND_API_URL`); the harness sets it to an in-sandbox catch (so it
  is not declared in `subject.env`) that captures the app's sends without touching
  the internet. Verify the app actually reads that variable, because a run whose
  catch captured zero sends warns at teardown for exactly that. `kind` must be
  `fake`; a real inbox names a saved `comms.email.connection` instead; `port` ≤ 65534
  (the catch reserves `port+1` for the read-only inbox listener the shared-world
  route getHost-exposes). `recipients[]` = `{ lane, address? }`: omit the list
  and the parser fills one deterministic address per participant
  (`<laneId>@example.test`) so every participant can do email. When declared, a
  `lane` must be one of the study's real participant ids (list or group ids, or the
  generated `lane-01..lane-NN` under a count). An unknown participant id is a hard parse error
  listing them, zero addressed participants is a hard error, partial coverage warns
  with the uncovered participants. Each addressed participant's actor prompt is extended with
  the full handoff: its address ("enter exactly that"), the inbox URL, and the
  wait steering ("waiting for an email is normal, not a blocker").
  `external` switches the funnel to an adopter-hosted catch, which is what
  makes comms work on planes humanish does not provision (app-url /
  operator-provisioned): `{ catchBaseUrl, inboxBaseUrl?, authTokenEnv? }`. The
  operator runs the catch and points their own app's email-API base URL at it.
  `humanish comms catch` runs the same implementation humanish deploys
  in-sandbox, so the capture shape, inbox surface, and drain contract cannot
  drift between the two planes. `injectEnv` is then absent and meaningless, since
  there is no subject env for humanish to inject. humanish keeps every other
  part: per-participant addresses, the injected inbox handoff, a fail-closed readiness
  probe before any actor spend (GET /health must return the
  `humanish-comms-catch` marker, so a proxy answering 200 for everything cannot
  pass for a catch), the teardown drain over `GET /deliveries`, and the same
  digest-only evidence. `authTokenEnv` names an env var holding a bearer token
  for the drain read. The name is recorded as evidence; the value never
  persists. A live run refuses a token shorter than 16 characters, or not
  well-formed Unicode, before it probes the catch
  (`HUMANISH_COMPUTER_USE_COMMS_TOKEN_INVALID`,
  `HUMANISH_SHARED_WORLD_COMMS_TOKEN_INVALID`), as
  `humanish comms catch --token` does, and scrubs the token and its encoded
  forms from every comms warning. Declaring `external` on a harness-provisioned subject warns: two
  catches would exist and the app would point at humanish's own. `linkOrigin`
  is an optional operator-declared origin the app bakes into links when it
  differs from the serve origin; the harness rewrites captured links through it
  so a clicked link resolves to a reachable host. Captured mail is drained into a
  digest-only `humanish.comms-thread.v1` artifact (from/to/subject/link digests +
  an OTP count; no raw address/link/code persists). The readable proof a
  persona saw the email is its screenshots of the inbox page. Requires `python3`
  in the subject sandbox (the stock E2B desktop template has it).

### Communication connection setup

`.humanish/local/comms.yaml` is a project-local, non-secret configuration file:

```yaml
schema: humanish.comms-connections.v1
connections:
  agentmail:
    provider: agentmail
    apiKeyEnv: AGENTMAIL_API_KEY
```

AgentMail supports setup and fresh per-participant email receiving. Connection names use lowercase
letters, digits and hyphens, beginning with a letter, up to 48 characters.
`apiKeyEnv` names an environment variable; it never contains its value.
Invalid fields, unsupported providers and unsafe filesystem paths are rejected.
Adding an existing name with different settings refuses to overwrite it.

`comms connections list --json` returns `humanish.comms-setup.v1`: configured
profiles and local key presence/source, not provider authentication or delivery.
`comms providers --json` returns `humanish.comms-providers.v1` with explicit
setup/receiving availability. The key store accepts `humanish keys set agentmail`.
Saving a connection neither modifies a study nor creates a provider resource;
a supported study explicitly selects `comms.email: { connection: agentmail }`.
Optional `allowedOrigins` lists exact additional HTTP(S) origins; `linkOrigin`
participates in the existing provisioned-subject origin rewrite. Connection
selection cannot be combined with capture settings, recipients or provider options.
The derived internal kind is `real`; do not write `kind` beside a connection.

`comms check --online --json` returns `humanish.comms-check.v1`. Authentication,
credential presence, unknown permissions/capacity and untested delivery are separate.
`comms configure` previews/saves an ignored local manifest; `comms recover`
inspects or explicitly recovers privately owned interrupted leases.

Real receiving writes `humanish.comms-receiving.v2` count-only evidence with
participant-local message IDs, observation/publication timestamps, limitations,
acquisition and cleanup status. It contains no raw addresses, bodies, provider IDs
or content digests. `run.json` embeds the final projection as `commsReceiving` and
carries `publication.restrictions: [real-communications]`. Verification keeps the
run local-only regardless of screenshot redaction. See the
[receiving contract](https://humanish.dev/docs/email-receiving).

A study's result has one schema on every route, `humanish.study-result.v1`
(`src/run/study-result.ts`), with `route` and `studyId`. 0.109.0 removed `labId`, which 0.108.0
wrote with the same value. Route-specific fields stay on their route's result. `humanish run`
with no study, `observe`, and a refusal made before a route is picked keep
`humanish.run-result.v1`. The evidence record stays `humanish.run-bundle.v4` in every case.
The computer-use result carries `plan` (the pre-flight participant table: concurrency, waves,
per-participant session budget, worst-case sandbox-minutes), `lanes[]` (always present,
length 1 at N=1; per-participant status/judgedStatus/session/sandbox/subject), and `laneSummary`
(passed/skipped/harnessErrors/hollow counts, and `judged`). In `lanes[]`, `status` is how the
participant's session ended (`blocked` for a skipped participant, `failed` when the harness failed
before a session), `judgedStatus` is what the run counts it as (`judgedStatus` in
`src/run/judge.ts`), and `ok` is `judgedStatus === "passed"` for a live participant; a dry-run
participant is ok as a contract. A passed session that never engaged has
`judgedStatus: "incomplete"`, and one whose closing message reports a blocker has `"blocked"`. A
participant whose session threw, whose desktop failed under a session that did not pass, or whose
session ended in `harness_error` has `"failed"`, as does an `actor_error` session. A
provider-cleanup or provider-policy failure leaves the participant `"passed"` and counts only in
`laneSummary.harnessErrors`. A skipped participant has `"blocked"`, or `"failed"` when its desktop
also failed. A dry-run participant has no `judgedStatus`, and neither does a live participant the
result has no outcome for, which has `status: "contract_proof_only"` and `ok: false`.
`laneSummary.judged` counts the participants under each judged status that at least one has, for
example `{ "passed": 4, "blocked": 2 }`; its keys are `passed`, `blocked`, `failed`, `timed_out`,
`incomplete` and `abandoned`. It is absent on a dry run and when the result has no participant
outcomes. The top-level `session`/`sandbox`
mirror the first participant and `subject.commit` is unanimity-gated across participants
(omitted with a divergence warning when participants resolve different commits). At N=1
the run bundle is byte-stable with the pre-fan-out output; only the result
projection changed. A fan-out run records a `cua-lab.fanout.plan` bundle event, and
each participant's outcome event (`cua-lab.session.<completionReason>`, `cua-lab.session.error`
or `cua-lab.session.blocked`) carries its reason. A `cua-lab.session.<completionReason>` event's
level is `info` when the participant's judged status is `passed` and `warn` otherwise, and its
message names the judged status;
`ok = observer.ok ∧ every participant ok ∧ no failed adapter or declared-scorer verdict`,
where a dry-run participant is ok as synthetic and a live participant must pass
`participantPassed` (`src/run/judge.ts`): not skipped, status `passed`, no harness
error, engaged, and no self-reported blocker.

Explicit failed-participant reruns are supported on the CUA fan-out route via
`humanish run <study> --rerun-failed-from <run-id> [--participants <ids>]`, where a
participant id is a declared `participants` entry id, or `lane-01`, `lane-02`, … by position.
The source run must be a live CUA fan-out bundle. humanish creates a new run for
the selected failed/blocked/timed-out/hollow participants (or explicit participant ids), leaves
the source verdict unchanged, and records lineage as `run.rerun` plus a
`cua-lab.fanout.rerun` event: source run id, selected participant ids, and previous participant
statuses/reasons. Each `run.rerun.previous[]` entry keeps the source stream's `status` and adds its
`judgedStatus` when the source recorded one; the event names a participant whose two differ as
`p2 was blocked (session passed/goal_satisfied)`. This is intentionally not automatic retry; a passing rerun is a
nondeterminism candidate for human/product scoring, not a rewrite of the old run.
Without `--participants`, a participant is selected when its stream's `judgedStatus` is not `passed`.
That field is the judge's status (`judgedStatus` in `src/run/judge.ts`), so a goal_satisfied
session that reported a blocker counts as blocked. A source bundle without `judgedStatus` falls back
to the stream's trace status, its actor status and completion reason, and a zero-action check.

Study files are human-authored `.yaml` source under `humanish/studies/*.yaml` for
committed public-safe studies, or ignored `.humanish/studies/*.yaml` /
`.humanish/local/studies/*.yaml` for private local dogfood. A v3 key the declared route
does not read is an error, so a study file never silently claims behavior that did not run.
A name found only in one of the three `labs/` directories is refused: a v2 file with
`HUMANISH_STUDY_V2_UNSUPPORTED`, and a v3 file with `HUMANISH_STUDY_RETIRED_DIRECTORY`, whose
message names the matching `studies/` directory to move it to. A path to a v3 file runs wherever
the file is. `study list --json`
lists the refused files in `retired`, each `{ path, code, message }`.

Committed fixture (`humanish/studies/first-run.yaml`):

```yaml
schema: humanish.study.v3
id: first-run
title: First-run synthetic Observer
description: >-
  Writes a preview run: a synthetic run bundle and Observer for four participants. Needs no browser,
  model or keys, and costs nothing. Run it with humanish run first-run.
route: preview
mode: dry-run
subject:
  source: this-repo
actor:
  type: synthetic-persona
participants: 4
defaults:
  open: true
```

## Run Bundle

Run bundles are the evidence record. Observer data, review Markdown, feedback
drafts, and issue text are projections from the bundle
([decision 0001](../decisions/0001-run-bundle-is-the-source-of-truth.md)).

Core-owned fields:

- `schema`
- `runId`
- `mode`
- `simCount`
- `createdAt`
- `cwd` (always `[target-cwd]`)
- `artifactRoot`
- `source.git`
- `lifecycle`
- `simulations`: one record per participant. On the computer-use and shared-world routes, a
  study that declares `participants[].startAfterMs` gives each record `arrival:
  { startAfterMs, scheduledAt?, startedAt? }`: the participant's offset (0 when its entry declares
  none), the moment the run started its participants plus that offset, and when its desktop was
  requested, which is later than `scheduledAt` when it waited for a free slot. A dry run records
  only the offset, and a participant that never started has no `startedAt`. The record's own
  `startedAt` is the run's creation time.
- `streams`
- `events`
- `redaction`
- `artifacts`
- `review`
- `feedbackCandidates`
- `study` (optional, additive): which study file produced the run,
  `{ id, path?, origin? }`, where `origin` is `committed` (`humanish/studies/`; a run saved by
  0.108 or earlier can name `humanish/labs/`), `ignored` (a local overlay), or `explicit` (a path
  the operator passed). Runs saved by 0.108 and earlier also have `lab` with the same value;
  0.109 writes `study` only. `study` is absent on bundles written before this contract and on
  library callers who hand a `StudyConfig` directly; such a run has no study. Readers go through
  `studyProvenanceOf` (`src/run/study-provenance.ts`): a valid `study`, else a valid `lab` from
  an older run, else `inferLegacyStudyId`, which reads the `persona.source` or `scenario.source`
  convention `study:<id>`, or `lab:<id>` from runs written before 0.108, and nothing else.
- `subject` (optional, additive): structured subject provenance,
  `{ source: clone | app-url | local-tree | desktop-cli | local-app, repo?, product?, commit?,
  archiveSha256?, dirty?, envNames?, state }` where `state` is `{ provenance: seeded |
  unpinned | declared-not-run | undeclared | external-public, seed?: [{ name, when,
  commandDigest, ok?, exitCode?, timedOut?, durationMs? }], externalEnvNames?
  }`. Emitted by the computer-use and shared-world routes and the clone
  scripted-browser route; absent on pre-existing and other bundles. `repo`/`commit` are clone-route fields; `archiveSha256`
  (64-hex sha256, the local-tree provenance pin) and `dirty` (host git
  porcelain status at pack time) are local-tree-route fields, additive since
  `humanish.run-bundle.v1`: a dirty working tree cannot be commit-pinned, so
  the archive content digest stands in for it. `product` is the desktop-cli field: the
  `subject.product.name` the study declares, with state `undeclared`. A computer-use
  run of a desktop-cli study saved before this field existed records `app-url` with no
  `product`. `local-app` is an in-process run of a local-app study, the caller's running app
  with no code pin and state `undeclared`; one saved before that value existed records
  `app-url`. `commandDigest` is the
  sha256-16 of the exact seed command; command text and env values never
  appear. `humanish verify` fails closed when a live `local-tree` bundle carries
  no well-formed `archiveSha256`, in addition to the existing `subject state
  provenance` check.
- `desktopTemplate` (optional, additive): the custom E2B desktop template (image)
  the run's sandbox(es) launched on, from `execution.desktop.template`, so the
  evidence shows which image ran. Present only when a template was configured;
  absent == the stock `desktop` template, so every pre-existing bundle is
  byte-stable. Public-safe (a template name is not a secret).
- `attributionClass` (optional, additive): `isolated | shared-world`. Absent ==
  `isolated`, so every existing bundle is byte-stable. It is the
  interaction-attribution axis, independent of the persona-sampling
  evidence classes. Set to `shared-world` by the shared-world route, paired
  with `sharedWorld`.
- `sharedWorld` (optional, additive): the shared-world evidence block
  (`humanish.shared-world.v1`); see [Shared-World Evidence](#shared-world-evidence)
  below. Present only on shared-world runs; verified fail-closed by the
  `shared-world evidence` check in `humanish verify`.

Adapter-owned fields:

- `source.packageName`
- `source.humanishSource`
- `persona`
- `scenario`
- target-specific stream labels and public-safe summaries

Abbreviated synthetic fixture (omits `cwd`, `simulations`, `streams` and `events`):

```yaml
schema: humanish.run-bundle.v4
runId: synthetic-run-bundle-2026-06-02t10-00-00-000z-proof
mode: dry-run
simCount: 1
createdAt: "2026-06-02T10:00:00.000Z"
artifactRoot: .humanish/runs/synthetic-run-bundle-2026-06-02t10-00-00-000z-proof
source:
  packageName: fixture-app
  humanishSource: present
  git:
    schema: humanish.git-state.v1
    status: clean
    capturedAt: "2026-06-02T10:00:00.000Z"
    head:
      shortSha: null
      refState: unknown
    changes:
      staged: 0
      unstaged: 0
      untracked: 0
      total: 0
    note: public-safe synthetic fixture
persona:
  id: synthetic-maintainer
  name: Synthetic Maintainer
  source: humanish/personas/synthetic-maintainer.yaml
  sourceDigest: synthetic
scenario:
  id: first-run-smoke
  title: First-run smoke
  goal: Prove setup and verification without private data.
  source: humanish/scenarios/first-run-smoke.yaml
  sourceDigest: synthetic
lifecycle:
  - at: "2026-06-02T10:00:00.000Z"
    event: run.created
    message: Created synthetic contract fixture.
redaction:
  status: passed
  notes: Synthetic fixture only.
artifacts:
  run: run.json
  reviewJson: review.json
  reviewMarkdown: review.md
  observerData: observer/observer-data.json
  events: events.ndjson
review:
  schema: humanish.review.v1
  verdict: contract_proof_only
  summary: Synthetic contract fixture generated.
  gaps: []
feedbackCandidates: []
```

## Shared-World Evidence

The shared-world topology is the declared override of the `per-lane-worlds`
default: N distinct participants drive one provisioned, mutable service plane (one
app + one seeded DB) so their actions interact through shared state. The one
subject plane is provisioned via `subject.source: clone` (a fresh `git clone`) or
`subject.source: local-tree` (the operator's own working tree, packed on the host
and provisioned in-sandbox in place of a clone - see `subject.localTree` above);
both sources are accepted on the shared-world route.

Current runs write only the concurrent shape below. The sequential shape came from the
sequential shared-world route, which 0.106.0 removed. Only bundles written before
0.106.0 carry it, and `humanish verify` still checks them
(`tests/run/legacy-sequential-shared-world.test.ts`). The sequential rules below apply
to those bundles.

A shared-world bundle adds two additive, optional fields, added under `humanish.run-bundle.v1`
(absent on every other bundle):

- `attributionClass: isolated | shared-world`: a separate attribution axis
  ("how well did the run attribute interaction?"), distinct from the persona-sampling
  evidence classes ("how representative is the actor?"). Absent == `isolated`.
- `sharedWorld` (`humanish.shared-world.v1`): two variants discriminated by
  `topologyMode: "sequential" | "concurrent"` (`sharedWorldEvidenceFindings` in `src/verify/shared-world.ts` branches on
  it first; unknown/missing or a mismatched shape fails closed). Common fields:
  - `topology: shared-world`
  - `topologyMode: sequential | concurrent`
  - `roleCount`: the declared number of participants.
  - `plane: { commit?, seedDigest, envNames, hostDigest?, exposure?, publicOriginDigest?, declaredOriginDigest? }`: the one
    shared-plane provenance. `seedDigest` is the sha256-16 of the ordered seed-step
    command digests (the seed recipe identity, not the runtime state); `envNames` are
    names only. `hostDigest`/`exposure` are concurrent provisioned-getHost-only, and
    `publicOriginDigest` is concurrent external-public-only (below).
  - `planeClass?: provisioned-getHost | external-public` and `lobbyConvergenceDigest?` are
    concurrent-only (below); both absent on the sequential shape.
  - `attributionLimits: [...]`: the verify-enforced attribution ceiling (the set
    differs per `topologyMode`, below).

  Sequential shape (`topologyMode: sequential`; only in bundles written before
  0.106.0):
  - `sequence: [roleId, …]`: the role ids that actually took a turn, in declared order.
  - `skippedTail` (optional, live sequential only): `{ afterRoleId, roles,
    cause, maxTotalUsd?, estimatedTotalUsd? }`. Each ordered `roles` entry names
    `{ roleId, simId, streamId }` for an unstarted participant. Together with the
    executed prefix it must account for the full declared denominator. The
    predecessor must have a matching `harness_error`, explicit `session_error`,
    `usage_unreported`, or measured `study_spend_limit`. Only the last cause
    carries budget figures, using the same per-participant estimates as the
    tracker. Blocked participants need a matching `simulations[]` entry, stream and
    blocked-event evidence, with no actor, trace, screenshot or invented timeline turn.
    Historical bundles without this field still require every role in the timeline.
  - `timeline: (checkpoint | turn)[]`: a harness-clocked, strictly alternating
    timeline that starts `cp-baseline`, alternates checkpoint → turn → checkpoint,
    and ends on a checkpoint:
    - checkpoint = `{ kind: checkpoint, name, digest, deltaFromPrev }`; `digest` is
      sha256-16(scrub+redact(probe stdout)); the record is digest-only (no
      value-shaped field). `deltaFromPrev` is true when the observed state changed
      across the intervening turn.
    - turn = `{ kind: turn, roleId, simId, streamId, commit?, seedDigest }` references
      a real `RunBundle["simulations"][number]` and `RunBundle["streams"][number]`; carries the
      plane provenance it observed
      (identical across turns by construction; this is the single-plane proof).
  - Sequential `attributionLimits` must contain `sequential-only`, `no-concurrent-races`,
    and `delta-attributed-to-turn-not-action`.

  Concurrent shape (`topologyMode: concurrent`: N personas drive one
  getHost-exposed plane at once; no `timeline`/`sequence`):
  - `plane.hostDigest`: sha256-16 of the harness-minted `getHost` origin every actor
    drove (a first-class provisioned-subject target). A digest, not the raw
    URL: a getHost URL embeds the live sandbox id and matches the publish-safety e2b-URL
    redaction, so it never lands raw in a published bundle (the raw tokenless URL is
    surfaced only on the ephemeral study result). The orchestrator confirms the URL is
    tokenless (no authKey) before digesting.
  - `plane.exposure: synthetic`: the required author attestation that the subject behind
    the internet-reachable getHost URL is synthetic seeded data (author-trust + a
    provenance gate, not a no-real-data guarantee).
  - `laneWindows: [{ roleId, simId, streamId, startedAt, endedAt, verdict, routeHostDigest,
    commit?, seedDigest }]`: one harness-clocked window per actor; overlapping windows
    prove ≥2 personas were active simultaneously. `routeHostDigest` == `plane.hostDigest`
    (every actor drove exactly the harness-minted host).
  - `stateSeries: [{ timestamp, digest }]`: cadence digests of the shared world under
    load (baseline + periodic + final). Digest-only: the allowed-keys tripwire permits
    only `timestamp` + `digest` (no per-delta→actor field, because causation under concurrency
    is structurally inexpressible).
  - `outcomes: [{ roleId, simId, streamId, status, completionReason?, ok }]`: per-persona
    outcome (the "M of N succeeded" headline).
  - Concurrent `attributionLimits` must contain `concurrent`,
    `best-effort-causal-attribution`, `non-deterministic-shared-state`,
    `window-and-snapshot-granularity`, `contention-observed-not-proven-safe`,
    `state-change-not-isolated-to-actors`, and must not contain `sequential-only` or
    `no-concurrent-races` (a sequential guarantee on a concurrent run is an overclaim).

The `shared-world evidence` check in `humanish verify` is fail-closed (live runs only;
dry-run contract bundles are skipped). It dispatches on `topologyMode` first.
Sequential: the timeline must be well-formed (start `cp-baseline`, strictly alternate,
end on a checkpoint, turn order == sequence, sequence length == roleCount == turn
count, no `laneWindows`); every turn's simId/streamId resolves; every checkpoint digest
is sha256-16 with no value-shaped field; all turns share one plane provenance; the
mandatory limits are present; and a passed run shows ≥1 checkpoint `deltaFromPrev` (the
delta-on-pass gate). Concurrent: no `timeline`; laneWindows and outcomes each
cover exactly roleCount and stateSeries is present; the required limits are present and the forbidden ones absent;
`plane.hostDigest` present and every `routeHostDigest` equals it;
`plane.exposure == synthetic` and `subject.state.provenance == seeded` (the
synthetic-subject gate); stateSeries snapshots are digest-only (allowed-keys tripwire);
all laneWindows share one plane provenance; and the concurrency-on-pass gate: a passed
run must show ≥2 overlapping laneWindows and a stateSeries delta whose timestamp is
AT/AFTER an overlap interval start (otherwise it was not actually concurrent, or the
world never changed under load). The per-participant no-engagement guard applies to both.
Checkpoints / stateSeries persist digest-only by default until the
[PII/PHI detector](https://github.com/danielgwilson/humanish/issues/108) lands.

What the bundle can / cannot claim. Sequential: each role's own behavior at full
fidelity; the observed system outcome as an ordered digest sequence; and the
sequenced-interaction proof (role B entered a world already containing role A's mutation;
the checkpoint after A strictly precedes B's turn). It cannot claim action-granular
causation, concurrency/races (sequential-only), or exact-state determinism. Concurrent:
each persona's own behavior at full fidelity; per-persona outcome against the contended
world ("M of N"); proven concurrency (overlapping windows); and system-state evolution
under load (the stateSeries) with best-effort temporal correlation. It cannot claim
strict causal attribution of a delta to an actor (concurrent ⇒ ambiguous), determinism
of exact state, per-action granularity, or concurrency-safety (races are observed, never
proven absent). Limits: the deterministic $0 gate proves the plumbing + the
attribution contract. A kept 2026-06-17 live receipt separately proves one
bounded three-persona trial against a synthetic plane. Neither the deterministic
gate nor that receipt proves scale, repeatability, or adopter-harness replacement.

### Concurrent plane classes: provisioned and external-public

The concurrent shape carries a plane-class discriminator, `sharedWorld.planeClass:
"provisioned-getHost" | "external-public"`. Absent == `provisioned-getHost` (every existing
concurrent bundle byte-stable). It gates every getHost-specific verify assertion, so a getHost
claim can never leak onto the external-public class (or vice versa).

- `provisioned-getHost`: the historical plane described above: a `clone`/`local-tree` subject the
  harness serves + getHost-exposes in-sandbox. The harness minted the host, so it asserts the
  synthetic-seeded attestation (`plane.exposure: synthetic` + `subject.state.provenance == seeded`),
  the harness-minted host identity (`plane.hostDigest`, every `routeHostDigest == it`), and an
  authoritative in-sandbox checkpoint `stateSeries` with a delta-on-pass.

- `external-public`: a real, operator-owned public deployment used directly as the shared plane
  (`subject.source: app-url` + `route: shared-world` + `policies.allowPublicTargets: true` +
  `execution.concurrency > 1`). No getHost, no clone, no subject sandbox, no seed. The subject
  carries the ownership attestation `subject.publicTarget: { owner, authorized: true }` (the
  analog of `exposure: synthetic`: you cannot attest synthetic on a real site, but you must attest
  you own/operate it; author-trust, unverifiable by the harness). Evidence deltas, all
  asserted-absent (never silently dropped):
  - `plane.publicOriginDigest`: sha256-16 of the one observed origin the participants converged on. Every
    `laneWindow.routeHostDigest` (computed from that participant's CDP-observed final-URL origin) equals it.
    `plane.declaredOriginDigest` records the operator-declared origin as evidence only; a redirect
    can make the two differ. This proves inter-participant convergence on one origin, not harness control of the plane
    (weaker than getHost's `hostDigest`, and disclosed).
  - `plane.exposure` is absent (verify fails closed if `synthetic` appears, since that
    attestation would be false on a real site);
    `plane.hostDigest` is absent (the harness minted no host).
  - `subject.state.provenance == "external-public"` (never `seeded`, `unpinned` or `undeclared`).
  - `stateSeries` is omitted (Option A): no in-sandbox filesystem to authoritatively digest, so there
    is no authoritative shared-state proof. Concurrency-on-pass is relaxed to temporal co-occupancy
    only (≥2 overlapping `laneWindows`); there is no state-delta requirement.
  - `lobbyConvergenceDigest` (optional, strong, cheap): sha256-16 of the shared `/lobby/CODE` path
    all participants' CDP URLs converged on; present only when every participant converged on one code. Digest-only
    (the raw 6-char code and full URLs are runtime-only and never land).
  - `attributionLimits` must contain the concurrent family plus `external-public-plane`,
    `operator-attested-target-not-harness-controlled`, `no-synthetic-attestation`,
    `no-authoritative-shared-state-proof`, `concurrency-by-temporal-co-occupancy-only`; and must not
    contain `sequential-only`, `no-concurrent-races`, or any `seeded`/`synthetic` limit.

The getHost synthetic gate is deliberately not reachable from the app-url branch, and why: that gate
exists because getHost is internet-reachable and harness-owned (real data behind a harness-exposed
URL is the hazard). A public site the harness neither provisioned nor exposed has neither property,
so the gate's hazard does not exist there. Attribution stays `shared-world` (N participants, one plane); the
plane-control claim degrades from "harness-controlled" to "operator-attested, observed-only".

## Adapter

Adapters describe target-specific affordances without changing core contracts.

Core-owned fields:

- `schema`
- `id`
- normalized route/reference shape
- public-safety validation of adapter references

Adapter-owned fields:

- `name`
- `routes`
- route descriptions
- target-specific commands, paths, milestones, and vocabulary

Synthetic fixture:

```yaml
schema: humanish.adapter.v1
id: synthetic-cli-adapter
name: Synthetic CLI Adapter
routes:
  - id: help
    path: synthetic-cli --help
    description: Public-safe command discovery.
  - id: dry-run
    path: synthetic-cli run --dry-run --json
    description: Generate a synthetic run bundle.
```

## Persona And Scenario

Personas and scenarios define trial intent. They are adapter-owned source
documents that core copies into run bundles by digest and id.

Core-owned fields:

- schema naming rules
- id/source/sourceDigest references inside run bundles
- redaction gates before persona/scenario text can appear in public feedback

Adapter-owned fields:

- persona traits
- scenario goals
- steps and expectations
- accessibility or workflow constraints

Synthetic fixture:

```yaml
persona:
  schema: humanish.persona.v1
  id: synthetic-maintainer
  name: Synthetic Maintainer
  summary: Privacy-safe maintainer evaluating first-run clarity.
  constraints:
    - Do not use real personal data.
    - Treat credentials as env var names only.
scenario:
  schema: humanish.scenario.v1
  id: first-run-smoke
  title: First-run smoke
  persona: synthetic-maintainer
  goal: Prove setup, dry-run evidence, verification, and feedback drafting.
  mode: dry-run
  steps:
    - name: Inspect help
      expectation: Help explains setup and verification commands.
    - name: Verify bundle
      expectation: Verification passes without private data.
```

### Rich persona context

`humanish.persona.v1` supports optional multiline `background` (maximum 32,768
UTF-8 bytes). It preserves paragraph breaks and is included in autonomous
participant prompts. Invalid, empty or oversized backgrounds reject execution;
existing marker/control-character sanitization still applies. Unknown persona
fields and shortened legacy fields produce diagnostics. `summary` remains a
280-character description; constraints retain their eight-item/160-character
bounds with warnings.

Optional `writing_samples` is a list of up to eight messages the person typed
before, each up to 280 characters once whitespace is collapsed. Extra, longer
and non-text entries warn as constraints do. The persona section renders them
after the background as one sentence that numbers each sample and writes it as
a JSON string. A sample warns when it looks like it holds an email address, a
long number (seven digits, each apart from the next by at most one space, dot,
dash or slash, which a date with a four-digit year also has), or text
`redactEncodedText` would change. The participant reads it as written, and the
brief redacts only the last kind. `traitsApplied` adds `writing_samples:<count>`.
Persona compiler version 3 adds the samples; a persona without them renders the
same text as version 2.

Optional `traits.domain_familiarity: everyday` adds an opt-in everyday-user
directive that steers participants away from encyclopedic recall and hidden
shortcuts toward plausible first-try attempts, exploration, and help or hints.
Unsupported values warn and are ignored; omitting the trait sends nothing, even
when no `background` is set. Optional `knowledge_boundary` (up to 280 code
points; redacted before shortening with a warning when longer) renders as
`Knowledge boundary: <text>` after the familiarity directive so a study can
state what the participant knows and does not know in its own domain.
`traitsApplied` adds `domain_familiarity:everyday` and `knowledge_boundary:1`.
Persona compiler version 4 adds these two fields; a persona without them renders
the same text as version 3.

Profiles with background do not acquire implicit patience or skill directives.
Explicit traits still apply, with a reminder to review possible prose conflicts.
Legacy profiles retain medium defaults. `none_declared`/`none` access needs are
omitted. `keyboard_first` allows pointer fallback; `keyboard_only` does not.
These are prompt instructions, not evidence that a participant complied.

`humanish study show` adds `personas: [{ id, resolved, brief? }]`. A brief contains
`compilerVersion`, persona-section `text`, its pre-redaction `digest`, `redacted`,
and an optional source-file `sourceDigest`. It excludes task criteria and runtime
grants. This is authored context; whether a selected actor consumes it depends on
that route. Scripted checks do not become autonomous studies by declaring a persona.

Supported autonomous traces retain the same optional `persona.brief`; old traces
remain readable without it. Known provisioned values and recognized secret/path
patterns are scrubbed before persistence. The redacted projection is not an exact
prompt, and pattern scanning is not a personal-information detector. Recorded
computer-use context hints are notice items titled `Participant context hint`.
These disclose guidance supplied on turns that returned a provider response.
Failed requests may have uncertain delivery and are not included in this list.
Hints are not participant observations or proof of friction.

### Persona habits

`humanish personas build <sessions-file> --habits <file>` reads a
`humanish.habits.v1` YAML file. It sets the sentences the builder writes into
each persona's `background`; a run never reads it.

```yaml
schema: humanish.habits.v1
intro: "How this person plans a trip:" # optional, one line
measures: # optional; a field it does not list keeps the default line
  stops_added: # a number field: zero, one, other
    zero: they leave before adding a stop
    one: they add one stop
    other: they add about {value} stops
  shared_the_plan: # a true/false field: "true", "false"
    "true": they share the plan with a friend
    "false": they keep the plan to themselves
```

`{value}` is the rounded value and the only placeholder, and only number forms
take it. A number uses `zero` when the value is exactly 0 and `one` when it
rounds to 1, when the file gives that form; otherwise `other`, otherwise the
default line. A `{` or `}` outside `{value}` is refused. Each text is one
line of at most 280 characters. An unknown key, an unknown form, a form that
does not fit the field's values, or any other placeholder refuses the build
with `HUMANISH_PERSONAS_INVALID_HABITS`. A listed field the build does not use
is a warning.

## Actor Trace

Failed account participant requests may include an optional `failurePhase` in
`providerRequests`, identifying startup, the named Codex setup RPC, `turn/start`,
`response`, or cleanup. It is a finite local classification, never raw provider
text. Older receipts without it remain valid. The phase does not replace the
separate dispatch, usage, or cleanup evidence, and does not establish the cause
of a timeout. Participant outcome text includes the phase when available.

Three fields gain one entry per model request: `tokenUsage.turns`, `conversation.requests` and
`providerRequests`. From run bundle v4 they are only in the participant's trace file, and
run.json's `streams[].actor` and `streams[].liveActor` leave them out; the trace loader puts them
back ([run bundle contract](run-bundle.md#per-request-lists)).

Actors execute or simulate the trial. Actor evidence is the provider-neutral
`humanish.actor-trace.v1` (`src/actors/contract.ts`): Codex app-server items,
computer-use cycles, scripted browser steps, and in-sandbox terminal-agent exec
output all map onto one `ActorTrace`. Registered actors live in
`src/actors/registry.ts` (`codex-app-server`, `computer-use`, `openai-computer-use`,
`local-agent`, `scripted-browser`, `codex-exec`). A study that names
`pi-agent-core` or `claude-agent-sdk` fails to parse. There is no
`humanish.actor.v1`; that name never shipped.

Where the trace is stored depends on the run bundle version. From `humanish.run-bundle.v2`,
`streams[].actor` in run.json is the trace without `items`, and the full trace, with the stream's
screenshot entries as `artifacts`, is the file `streams[].trace.path` names (`actor.json`,
`actors/<stream>.json` or `actor-<surface>.json`). A v1 run.json holds the full trace inline.
`loadStreamTrace` in `src/run/stream-trace.ts` reads either; see
[run-bundle.md](run-bundle.md#participant-traces).

Core-owned fields:

- `schema`
- `provider` / `providerVersion`
- `protocol` (`json-rpc` | `json-stream` | `cua-loop` | `scripted-steps` |
  `terminal-exec`)
- `lane` (`code` | `computer-use` | `scripted-browser` | `terminal`)
- `persona` (`id`, `traitsApplied`, `promptDigest`)
- `capabilities.keyPlacement` (`external` | `in-sandbox-command-scoped`): where
  the actor's runtime key lives. It is registry metadata the engine enforces. The
  terminal agent declares `in-sandbox-command-scoped` (the agent-under-test runs
  inside the sandbox); every other actor is `external` (absent === external).
- `redaction` (`status`, `screenshots: n/a|raw|blurred|ocr_scrubbed`, `notes`)
- `startedAt` / `completedAt` / `durationMs`
- `status` / `completionReason` / `reason` (`completionReason` includes
  `step_failed`: a deterministic scripted step/expectation evaluated false,
  meaning the subject failed the script while the harness executed faithfully; and
  `budget_reached`: a computer-use session ended by a limit. The loop
  (`src/actors/computer-use/loop/ending.ts`) emits it when the time budget runs
  out after at least one material action, when `caps.maxUsd` or the
  study's shared spend threshold is crossed, when the adapter reports a local
  admission limit, or when the provider hits its output or context token limit.
  Every `budget_reached` session has status `incomplete`
  (`statusForCompletionReason` in `src/actors/computer-use/loop/trace.ts`), and
  `stopCause` names the limit. Other incomplete provider responses end as
  `harness_error`. None of these establishes that the goal was reached.
  `timed_out` remains the zero-progress wall-clock deadline outcome)
- `ids`, `counts`, `items[]`, optional `tokenUsage`, `capabilities`. `tokenUsage`
  may carry `cacheWriteInput` (tokens billed at the provider's cache-write rate,
  OpenAI 5.6+) and `turns[]` (per provider-request usage, the recorded fact
  long-context tier pricing needs). Both are additive and absent on
  producers that do not report them. Items may
  carry `at` (ISO-8601 recording stamp from the loop's clock) and, on
  click-like `ui_action` items (a click, double or triple click, or a mouse
  down or up at a point), structured `coord` (`x`/`y`). Both are additive:
  absent on older bundles and non-stamping producers, and absence means
  "timing/position unrecorded", never zero
- computer-use `ui_action` titles come from `describeCuaAction`
  (`src/actors/computer-use/loop/actions.ts`). The desktop actions API providers add are titled
  `triple-click (x, y)`, `mouse down <button>` or `mouse up <button>` with ` (x, y)` when the
  action named a point, `hold <chord> <ms>ms`, `read pointer` and `zoom <width>x<height> at
  (x, y)`
- optional `items[].region` and `items[].pointer`, on the computer-use `ui_action` of a read
  that completed and returned its result. A zoom's item carries `region` (`x`, `y`, `width`,
  `height` in desktop pixels) and a `screenshotRef` to the image the desktop returned:
  `screenshots/zoom-NNN.png` (under `screenshots/<participant id>/` for more than one
  participant), numbered from 001 in the order the participant zoomed. The frame is the region
  at the desktop's own pixels, as the screen held it; a provider that enlarges it for the model
  (the Anthropic provider does, to fit the screenshot size) sends a copy and the bundle keeps the
  crop. It is persisted, redacted, converted to WebP and verified as a screenshot is
  ([run bundle](run-bundle.md#zoom-and-screenshot-frames)). A pointer read's item carries `pointer` (`x`, `y`
  in desktop pixels), the position the read returned. An item with `region` is not a replay
  frame: the Observer shows its image on the zoom's activity row, and analysis offers it as a
  capture. A `screenshot` item before the last action of its batch, from a provider with
  `batchScreenshots`, carries a `screenshotRef` to the whole screen captured there,
  `screenshots/screenshot-NNN.png`, and no `region`: a replay frame. Additive: absent on other
  items and producers, and in older bundles
- optional `items[].watch` (`ActorWatch` in `src/actors/contract.ts`), on the
  computer-use `ui_action` of the wait during which a watch ended. A turn whose
  actions are only waits and screenshots, and that asks for wait time, sends no
  wait to the desktop: the loop looks at the screen every `waitSettings.idleWaitMs`
  and requests the next turn when a change holds still, speech arrives, a
  `stopWhen` rule, `dwell.when` or task `success` rule matches a look, the
  participant's wind-down or end arrives, or the watch's time passes
  (`src/actors/computer-use/loop/watch.ts`). A change of more than 24 tiles of
  16 pixels counts once it holds still at a look; one of 24 tiles or fewer once
  it has held still for more than 65 s with no tile within 4 tiles of it ticking
  or moving with a region of more than 24 tiles
  (`src/evidence/frame-change.ts`). The first watch's limit is the turn's
  planned length: the named waits' lengths, together up to `actor.maxWaitMs` (else
  600000), and `idleWaitMs` for each wait that names none, and at least
  `idleWaitMs`. Each further one in a row that ended at its limit, or that a
  change of 24 tiles or fewer woke, lasts twice as long, up to the larger of its
  planned length and that cap. An OpenAI participant names a length with the
  `wait_minutes` function tool; its computer tool's `wait` names none.
  `limitMs` is how long it could last; `askedMs` is what the turn's
  waits asked for, the same sum with no cap, so it is above `limitMs` when the
  named waits passed the cap and below it when the watch grew or the named waits
  were shorter than `idleWaitMs`; `wake` is `changed`, `speech`,
  `condition`, `limit`, `clock` (wind-down or end), `stalled` (a look got no
  frame; the next observation is a fresh one), or `stopped` (the study budget or
  the session's time ran out); `looks` counts its looks; `area` (`x`, `y`,
  `width`, `height` in pixels) bounds the change that woke it and is absent for
  other wakes and for a change still moving at the last look. A `notice` titled
  `watching the screen`, `lifecycle: started`, opens each watch. The turn's
  waits share the watch in order, in proportion to their planned lengths, and
  waits after the one carrying `watch` are titled `wait 0ms`. The look that
  ended a watch is the turn's `turn-NN` screenshot; other looks are not kept.
  Additive: absent on plain waits, other producers and older bundles
- optional `items[].namedMs`, on the computer-use `ui_action` of each wait that
  named its length: that length in milliseconds, as the participant named it,
  before `actor.maxWaitMs` or the watch's cap applied. An OpenAI participant
  names a length only through `wait_minutes`, so its waits with `namedMs` are
  that tool's calls. Its waits without it are the computer tool's `wait`, a
  `wait_minutes` call whose minutes were not a finite number above zero, and
  a call to a function it does not have. Additive: absent on waits that named
  none, other items and producers, and older bundles
- optional `items[].pointerPath` (`[{ x, y }]` in desktop pixels), on the
  computer-use `ui_action` of a completed action that moved the pointer: a
  move, a scroll, a drag, or a click, press or release at a point. It lists the
  points the pointer passed through and ends where it rested; a pointer that
  went straight there has one point. The Observer draws the pointer from it.
  Additive: absent on actions that left the pointer where it was, other
  producers and older bundles. An action the desktop refused has no item
- optional `items[].pointerApproach` (`[{ x, y }]` in desktop pixels), on the
  computer-use `ui_action` the pointer glided toward under
  `execution.pointer: glide`: where the pointer was, then each point the glide
  sent, 16 ms apart, ending short of `pointerPath`'s first point. The action
  made the last move itself. The Observer draws a glided action from these
  points. Additive: absent when no glide was sent (the first action before the
  pointer's position is known, an executor without `glide`, the local VM, a
  glide that failed and was noted), other producers and older bundles
- optional `pointerMotion: "glide"` on the computer-use trace, beside
  `waitSettings`, when the loop glided the pointer: `execution.pointer: glide`,
  the default from 0.157.0. Absent when the study set `jump`, on other
  producers and on older bundles
- optional `items[].page` and `finalPage` (`{ origin, path }`, `TracePage` in
  `src/actors/contract.ts`): where a computer-use participant's browser was. The loop puts `page`
  on the `screenshot` item of each observation that read a URL: `turn-00-start` is the page before
  any action, `turn-01` the page after turn 1's actions, and dwell frames have their own.
  `finalPage` is the page of the session's last observation, which is a closing observation with
  no item when tasks are declared; it is absent when that observation read no URL. The screenshot
  items with a `page`, in item order, then `finalPage`, list the participant's path through the
  app. `origin` is the URL's scheme, host and port; `path` is its percent-encoded path. A query
  string, fragment and user info are never kept, and a non-web URL keeps its scheme only
  (`{ origin: "about:", path: "" }`). Redaction (`tracePage` in `src/evidence/trace-page.ts`):
  a path segment becomes `[REDACTED_URL_PART]` when it percent-encodes a letter, digit, `-`, `.`,
  `_`, `~` or `%`, or when any decoded reading of it is email-shaped, holds a run of 16 or more letters,
  digits, `-` and `_` with a piece of 8 or more characters mixing letters and digits, or changes
  under the trace text redaction (the study's secrets, then `redactText`). The whole path then
  goes through that redaction, is cut to 1024 characters ending `[TRUNCATED]`, and is withheld
  whole when verify's trace scan would still read it as sensitive or opaque. A host label
  shaped like that token run becomes `[REDACTED_URL_PART]`, then the origin goes through the same
  redaction (an E2B sandbox host becomes `[REDACTED_SECRET]`). When origin and path together
  still change under that redaction (a study secret that is a whole link), both become
  `[REDACTED_URL_PART]`. A token shorter than 16 characters, an
  all-digit id and personal data in readable words stay, so the sharing rules for synthetic data
  still apply. Pages come from the browser-state probe, which hosted runs have on Chrome and
  Chromium only; a Firefox participant, or one whose probe is unavailable, has screenshots without
  pages. The local browser route and the shared-world route record none. verify reports a page
  whose path holds `?` or `#`, or whose origin is neither a redaction marker nor a scheme with an
  optional host and port, as a public-safety finding. Both fields are additive; absence means "page not recorded"
- optional `modelSettings` (`humanish.model-settings.v1`): how the model was
  asked to run, alongside `ids.model` which says which model it was.
  `reasoningEffort` records the value the request actually carried,
  including the provider default when a study declared nothing. The resolved
  value is what produced the trace, and recording "unset" would misdescribe
  the run. Absent when a provider declares no settings and on every
  pre-existing bundle; tolerated by verify. It exists because effort was
  unreachable from a study, which made every run take the default silently. Effort
  is part of who the participant was rather than of how the instrument was tuned
  (docs/principles/actor-fidelity.md), so a trace without it is a result missing
  half its sample description
- optional `modelSettings.serviceTier`: `fast` or `ultrafast` when the study
  declared `actor.serviceTier`, so every first-party OpenAI CUA request carried
  `service_tier: "fast"` (OpenAI Fast mode) or `service_tier: "ultrafast"`
  (OpenAI Ultrafast mode). Absent when undeclared. Each
  `tokenUsage.turns[]` record of such a trace has `serviceTier`, the tier the
  response says served it: `priority` or `fast` bill at the model's Fast mode rate
  in `src/run/pricing.ts`, `ultrafast` bills at its Ultrafast mode rate, and
  `default`, which OpenAI serves when traffic ramps too fast, bills at the
  standard rate. `estimatedCost.breakdown.fastTurns` and
  `estimatedCost.breakdown.ultrafastTurns` count the requests priced at each tier.
- optional `modelSettings.maxOutputTokens`: the declared positive integer
  `actor.maxOutputTokens`, passed to every first-party OpenAI CUA response
  request, including reasoning output. Absent when undeclared. The first request
  of a session uses `min(maxOutputTokens, 1024)`, or 1024 when undeclared, and
  closing requests use `min(maxOutputTokens, 3072)`, or 3072 when undeclared; the
  first request also carries the opening screenshot as an
  `input_image` after the instructions. Unsupported routes,
  custom provider/session hooks, and per-participant overrides fail before allocation.
  This is an output-token limit, not an input-token, request-count or billing cap.
  A reply cut off by it runs no action. The first-party OpenAI provider sets that
  reply aside, and the loop sends the same request once more after booking the
  cut-off reply's usage and checking the spend caps; the trace records a
  “provider reply cut off by the output limit; asking again” notice. A second
  cut-off reply to the same request ends the session with
  `stopCause: provider_output_limit`.
- optional `waitSettings`: the wait lengths a computer-use participant's session
  applied, in milliseconds, defaults included. `maxWaitMs` is the longest one
  wait action lasts (`actor.maxWaitMs`, else 120000, or 30000 on a desktop with
  speech); in a turn with another action a longer wait is shortened to it.
  `idleWaitMs` is how long a wait that names no duration lasts in a turn that
  only waits or takes screenshots (`participants[].idleWaitMs`, else
  `actor.idleWaitMs`), and the time between looks at the screen while the loop
  watches such a turn, at most 30000 on a desktop with speech. `settleWaitMs` is
  how long a wait that names no duration lasts after an action in the same turn,
  and the time to a watch's quick look after a large change. A watch's length
  grows to `actor.maxWaitMs`, else 600000, which `waitSettings` does not record;
  each watch's `watch.limitMs` does. The named waits of a turn that only waits
  are watched for their lengths, together up to that cap, past `maxWaitMs`. A wait sent to the desktop has a
  `ui_action` titled with its planned length, which a stalled wait keeps. A
  watched wait's `ui_action` is titled with the part of the watch it covered.
  Absent on other routes and on earlier bundles
- optional `conversation`: how the first-party OpenAI computer-use provider
  carried the conversation between requests. `mode` is `threaded` (the server
  kept it through `previous_response_id`) or `explicit_context` (the server kept
  none). `explicitReason` says why: `configured` (`zeroDataRetention`),
  `zdr_rejection` (the organization rejected server-side state; `switchedAt` and
  `switchedAtRequest` say when) or `stateless_api` (the provider's API keeps no
  conversation, so every request carries it; no run warning is given for it). With `zdr_rejection`, `rejection` names the
  answer that made the switch: `zero_data_retention` (the error named it),
  `previous_response` (a 400 that refused or could not find the
  `previous_response_id`) or `stored_item` (a 404 for an item the server never
  kept, "Item with id '...' not found"). In `explicit_context` each request carries the
  conversation from the client, with `store: false` and the reasoning returned
  in encrypted form. It carries the opening message, every exchange of a reply
  with the outputs that answered it, and the latest reply. Past an estimated
  64,000 input tokens it is cut down to 32,000 in one step: the opening
  screenshot is dropped first, then the oldest exchanges become lines of a note,
  sent as an assistant message, that keeps their reasoning summaries, messages,
  actions and `wait_minutes` calls as text, with any text that came back with
  their screenshots or in a function call's output, such as how a wait ended.
  Past 32,000 characters the note keeps its first four lines and its newest
  ones, and names the turns between them as not listed.
  The two newest exchanges are always carried whole, even when they alone pass
  the budget. Between cuts each request starts with the whole previous request,
  so the provider's prompt cache can serve all of it; the request after a cut is
  billed as new input. `tokenUsage.turns` has each request's `cachedInput` and
  `cacheWriteInput`. `summarizedTurns` counts the earlier exchanges the latest
  `explicit_context` request no longer carried whole: lines of the note, or
  only counted once the note reached its cap.
  `requests[]` has one entry per participant turn or impressions request: its `mode` and, in
  `explicit_context`, `carriedExchanges`, `carriedScreenshots` and
  `estimatedInputTokens`. The impressions-only request has `kind: impressions`;
  the optional `kind` field is absent on participant turns and in older bundles.
  The Anthropic computer-use provider's requests are all `explicit_context` with
  `explicitReason: stateless_api`; each entry carries `carriedExchanges`,
  `carriedScreenshots` and `requestBytes`, the size of the body sent, which the Messages API
  limits to 32 MB. Once a request carries 60,000 input tokens, the server compacts the
  session: the participant writes first-person notes on everything the request carried, and
  answers from them. That request's entry has `compacted: true`. Later requests start with the
  reply that holds the notes and carry nothing from before it, so `carriedExchanges`,
  `carriedScreenshots` and `requestBytes` start again from there, and `summarizedTurns`
  counts the earlier replies that compactions replaced. The compaction is billed as an
  inference of its own: it has its own row in `tokenUsage.turns`, ahead of the reply's row. A
  compaction that writes as many tokens as the request's `max_tokens` has cut-off notes: the
  reply's actions run, but its notes and thinking are left out of the conversation, nothing
  before them is cut, the trace gets a `participant notes cut off` notice, and the next request
  compacts again. Notes that come back empty replace nothing. Closing requests do not compact. Bundles from before compaction may carry
  `clearedInputTokens`, the input the server's tool-result clearing removed from that request.
  Impressions carry the context the next turn would carry, with the same budget
  and summarization of older turns. The closing report and impressions requests
  send no `text.format`, so they can read the session from the prompt cache; the
  request states the JSON Schema in its input instead. A completed reply with no
  JSON the schema accepts, apart from a refusal, can be sent once more with the
  strict schema, only after the budget and time checks the first passed and with
  a time bound of its own. An impressions request sent twice has two entries. The
  closing report has no entry here. Each closing request that reported usage has
  its own row in `tokenUsage.turns` after the participant's requests. Billed input per request is in `tokenUsage.turns`. A
  participant that ran in `explicit_context` gets a run warning. Absent on other
  providers and on earlier bundles
- optional `affordanceUse` (`humanish.affordance-use.v1`): which kind of route this
  actor took (see Affordance Use below)
- optional `impressions`: what a computer-use participant said about the product
  at the end of its session. `status: collected` carries `items[]`, each a
  `kind` (`unclear`, `unfinished`, `untrustworthy`, `liked`, `missing`,
  `unlike_my_work`), a redacted first-person `text` of at most 500 characters
  and the `messageId` of the trace `message` that quotes it as
  `Impression (<kind>): <text>`. They are not counted in `counts.messages`. Up
  to six come from the closing account: a completed debrief's report, the
  participant's own final account when its provider writes a structured one
  (the Codex participant), or, when the participant ended the session itself
  without them, one impressions-only request (OpenAI computer-use, threaded or
  `explicit_context`). That request is recorded as `debrief` with `trigger:
  participant_end` and never has a `report` or `messageId`; it leaves the
  participant's `reason`, outcome and friction as they were. An empty `items`
  list means the participant named none. `status: not_collected` carries a
  `reason`: the closing report or impressions request was skipped or failed
  (including a reply cut off by the output limit), the participant ended the
  session without a structured closing account and its provider cannot ask for
  impressions (the Claude local agent), the closing account had no
  impressions, or the session stopped before a closing account. Every
  computer-use loop trace records one; absent on other routes and on earlier
  bundles. `debrief.report` keeps only `summary` and `frictionReports`.
  Impression messages do not count as participant-reported friction
- optional `estimatedCost` (`humanish.actor-estimated-cost.v1`): a token-derived
  cost estimate for this participant (see Run Cost Summary And Estimated Actor Cost).
  It is deliberately a different field from `tokenUsage.costUsd`: a bare
  `costUsd` is reserved for a real provider-returned charge, while
  `estimatedCost.estimatedCostUsd` is a rate-table multiply, named as an
  estimate so a reader can never confuse the two. Absent on
  the Codex app-server and scripted routes and on every pre-existing bundle; the
  terminal route records a `null` estimate. A `null`
  `estimatedCostUsd` is declared absent (unknown rate / no usage), never 0.

Unexpected actor-loop diagnostics live inside `items[]` as
`kind: notice`, `status: error` rows. They are public-safe evidence, not crash
dumps: redacted message, coarse phase, optional error name, last normalized UI
action, and last screenshot reference. They must not carry raw stacks, env
values, target URLs, or unredacted provider payloads.

Adapter-owned fields:

- the prompt, mission, persona text, and participant focus that produced the trace
- product-specific acceptance notes

Synthetic fixture (abridged; see `src/actors/contract.ts` for the full type):

```yaml
schema: humanish.actor-trace.v1
provider: codex-app-server
protocol: json-rpc
lane: code
persona:
  id: synthetic-maintainer
  traitsApplied: []
  promptDigest: synthetic
redaction:
  status: passed
  screenshots: n/a
  notes: Synthetic fixture only.
startedAt: "2026-06-02T10:00:00.000Z"
completedAt: "2026-06-02T10:00:01.000Z"
durationMs: 1000
status: passed
completionReason: turn_completed
reason: Synthetic dry-run fixture completed.
ids: {}
counts: {}
items: []
```

## Substrate

Reserved: `humanish.substrate.v1` is named here for layering intent but has
never shipped; no code emits or validates it. Substrate truth today lives
inside run bundles (per-stream transport and status) and study execution config
(`execution.target: local | local-cdp | e2b-desktop | e2b-terminal | modal-desktop | modal-terminal`). Do not emit this schema.

## Serve Result And Reserved Control-Plane Namespace

`humanish observe --all` reports `humanish.serve-result.v1`. The exported `ServeResult`
type and `SERVE_SCHEMA` constant in `src/observer/serve.ts` are authoritative:
mode (`loopback | exposed | share-safe-open`), the loopback host/port,
`publicUrl`, the `tunnel` provider/url, an `oauth` echo (`provider`,
`allowEmails`, `allowDomains`: operator-supplied allow rules, public-safe to
echo to the operator's own stdout, never persisted into any bundle), runs
listed, computed warnings, and the `ServeErrorCode` union. Exposure auth is
tunnel-edge only. As of 0.20.0 there are no `capabilityUrl`/`publicCapabilityUrl`
/`ttlMinutes` fields, no `--auth`/`--ttl` flags, and no `capability-link` mode
(the in-process capability-link auth was removed as a pre-1.0
breaking change).

Reserved: `/_humanish/api/*` is the serve control-plane namespace. Any request
under it answers `501` with error code `HUMANISH_SERVE_CONTROL_PLANE_DISABLED`.
Because the in-process auth gate is gone, a request that clears the edge (or a
loopback caller) reaches the `501` directly; no `401` comes first.
The typed `ServeControlPlane` parameter exists in the handler options and is
always `undefined` in v1; no code dispatches into it yet. Do not build against
the namespace; the reservation guarantees only that no run artifact or observer
asset will ever be served under it. See
[`docs/architecture/serve.md`](../architecture/serve.md) for the v2 seam
contract.

## Terminal Cost Ledger And No-Spend Proof

The terminal-product route (`src/routes/terminal/route.ts`), under the default
`runtimeAuth: openai-egress`, gives the in-sandbox agent command a placeholder and
keeps the key in an external E2B header transform; `openai-env` passes a real
provider key only to that command. Neither mode puts it in sandbox-global env or
metadata, so the no-spend claim must be derived from a ledger, never asserted. The
live run writes both to `terminal-ledgers.json` (a `cost` block + a
`noSpendProof` block, additive to `humanish.terminal-ledgers.v1`).

The cost ledger (`humanish.terminal-cost-ledger.v1`) has one line per category
(`product`, `media`, `payment`, `provider`) and follows a strict **null
discipline** that distinguishes three states and never conflates them:

- `usd: 0` is **known zero**: the category was metered and billed nothing.
- `usd: null` is **not measured**: no spend signal exists for the category on
  this run. `null` is written explicitly (never `undefined`-omitted, never guessed
  to `0`). A line with `null` says "this category exists but we did not measure
  it"; the no-spend proof reports it as unmeasured and does not claim it is zero.
- an **absent** line is **not applicable** (n/a) to the participant or run.

`knownTotalUsd` sums only the non-null lines (a `null` line contributes nothing
and is never coerced to `0`); `fullyMeasured` is true only when no line is null.
Core meters only the `provider` line, from the actor trace's `tokenUsage.costUsd` when present
(the Codex usage records the terminal route reads carry none today); `product`/`media`/`payment`
remain `null`, because no adopter can supply those signals until
[issue 347](https://github.com/danielgwilson/humanish/issues/347) lands. Without a measured
charge the `provider` line keeps `usd: null` and counts the participant's tokens. The route
passes Codex a model and prices the tokens once from it (the actor trace's `estimatedCost`); the
line carries that price as `estimatedUsd` with `source: estimated-token-usage`, the same figure as
the run bundle's `model-tokens` cost line. The estimate is not part of `knownTotalUsd`, so
`caps.maxUsd` and the no-spend proof do not count it. Tokens of a model with no rate stay
`source: unpriced-token-usage` with the model named in the note, and a run whose output had no
usage record has `source: unmeasured`. `knownTotalUsd: 0` with `fullyMeasured: false` means no
line of this ledger was measured. E2B time for the terminal sandbox is not a line of this ledger,
whose lines are checked against `caps.maxUsd`. The run bundle's `cost` summary prices it as a
`desktop-minutes` line (see Run Cost Summary And Estimated Actor Cost below).

```yaml
schema: humanish.terminal-cost-ledger.v1
currency: usd
lines:
  product: { usd: null, count: null, source: unmeasured, note: "…no signal yet…" }
  media: { usd: null, count: null, source: unmeasured, note: "…no signal yet…" }
  payment: { usd: null, count: null, source: unmeasured, note: "…no signal yet…" }
  provider:
    { usd: null, estimatedUsd: 0.37157, source: estimated-token-usage, note: "…estimated at…" }
knownTotalUsd: 0
fullyMeasured: false
```

The no-spend proof (`humanish.terminal-no-spend-proof.v1`) is derived from the
ledger. It vouches only for what it measured: `knownZeroLines` (proven zero),
`knownNonZeroLines` (break `satisfied`), and `unmeasuredLines` (the `null` lines
it explicitly cannot vouch for). `satisfied` is true only when every known line
is within `maxUsd` (for a no-spend run, `maxUsd: 0` ⇒ every known line is `0`).
Unmeasured lines never break it, so a ledger whose lines are all `null` is
`satisfied` with nothing proven. The `statement` says which case applies: it
names the measured lines and their dollars, the provider tokens that were counted
(with the counts, and their estimate or that they are unpriced), and the lines with
no signal; when no line was measured it says the proof was not established. A proof never claims zero on a
`null` line; verification fails closed if it does.

```yaml
schema: humanish.terminal-no-spend-proof.v1
maxUsd: 0
satisfied: true
knownZeroLines: []
knownNonZeroLines: []
unmeasuredLines: [product, media, payment, provider]
knownTotalUsd: 0
statement: "No-spend proof not established for maxUsd=0: no spend line was measured. …"
```

**Full caps enforcement (fail-closed, not advisory).** `caps.maxUsd`
is enforced against the ledger: if the observed known spend exceeds `maxUsd`, the
run fails closed (`HUMANISH_TERMINAL_CAPS_EXCEEDED`); `maxJobs` likewise when
a known job count is present; `maxMinutes` is the wall-clock kill (unchanged).
Unknowns (`null`) never trip a cap (we cannot claim a violation we did not
measure) and never grant a green pass (they surface as unmeasured). `verifyRun`
fails closed when a live bundle lacks the cost ledger or no-spend proof, when the
proof claims zero on a `null` line, or when known spend exceeds the declared cap.

## Run Status (identity + liveness index)

`humanish.run-status.v1` is `status.json`, written inside each run directory by
every route at run start, refreshed on a fixed cadence while the run is
alive, and rewritten when the run ends: `{ schema, runId, state: running |
finished | interrupted, mode, study?, sandboxes?, pid, startedAt, updatedAt, completedAt?,
signal?, reason?, outcome?, analysis? }`. A record written by 0.108 or earlier also has `lab`, with the same value as
`study`, and readers accept it. `sandboxes: none` is written at run start by a route that has no
way to create a sandbox for the run: a scripted run against an `app-url` subject. A run that may
create one has no `sandboxes` field. `humanish reclaim` reports such a run `clean` with
`reason: no-sandbox` without contacting E2B only when its `run.json` agrees: the scripted route
wrote it, its subject is no clone, it lists no provider resource or desktop minutes, and its
outcome marks no sandbox or provider cleanup unconfirmed. A missing or contradicting `run.json`,
a journal line or an earlier reclaim receipt that names a sandbox sends the run through the
normal E2B search.
`outcome` carries the bundle's `verdict`, `participants`, `estimatedCostUsd` and
`estimatedCostComplete` when the run finishes, with `ok` and `execution: { succeeded,
failures: [{ kind, message }], warnings? }` copied from `run.json`'s `outcome`
([Run Outcome](run-bundle.md#run-outcome)) in the same publication. An Observer
that does not render adds its `evidence` failure to both files. A record written
before `run.json` carried an outcome got `ok` and `execution` after the Observer
rendered and is the only copy of that run's `ok`; readers use it for such a run
only. The verdict is what the participants experienced; `execution` is whether the run
worked as an execution (`kind` is `harness`, `provider-cleanup`,
`provider-policy`, `sandbox-cleanup`, `evidence`, `cap` or `run`), and `ok`
reads both under the route's policy (`OUTCOME_POLICIES` in `src/run/judge.ts`).
`provider-policy` names a computer-use or shared-world participant whose Codex
app-server reported a disallowed item at any point in the session, or whose
output could not be checked (a byte, frame or event limit, a malformed line, or
a last frame cut off by anything but humanish's own signal, which is a run
warning with its byte count). It is recorded even when a request already failed for it,
because a step that tolerates a failed request (the debrief) would otherwise
absorb it, and it fails the run on every route.
`warnings`, in the same shape, holds the failures the policy lets warn and is
omitted when empty: on computer-use, shared-world and scripted runs, a
`sandbox-cleanup` entry for each sandbox whose release was not confirmed, with
the participant (or `subject`), the release warning and the
`humanish reclaim --run <id>` command. A local VM writes no receipt, so its
entry names the container and the `docker rm --force --volumes <container>`
command that removes it (through `limactl shell` on a Mac).
`estimatedCostUsd` is the participants-and-desktops estimate and excludes
analysis. `estimatedCostComplete` is the bundle's `cost.fullyEstimated`, written
with it at publish: false means some participant or desktop usage has no price
and the estimate is a lower bound. A record without it, as every record before
0.109, says nothing about completeness, and readers treat it as unknown.

`finished` means the run published its bundle. A process that leaves the run without publishing
one, as a route that throws or returns a refusal after the run started does, writes
`interrupted` with `reason: no-publish` and no `signal`; humanish 0.139.1 and earlier wrote
`finished` with no `outcome` there. `humanish reclaim --run <id>` (not `--check`) rewrites a
`running` record whose heartbeat is stale as `interrupted` with `reason: reclaimed` and
`completedAt` set to its last `updatedAt`, and reports `markedInterrupted: true`. Either way the
run is excluded from a study's duration and cost medians, which count only finished runs. Readers
older than `reason` read such a record as interrupted.

`analysis` is added to a `finished` record when automatic analysis starts in the run's own
process: `{ startedAt, endedAt?, state? }`. While it runs, the heartbeat refreshes `updatedAt`
again; `completedAt` stays when the participants ended, so a run's duration excludes its
analysis. When analysis ends, `endedAt` and `state` (the automatic analysis outcome's state:
`complete`, `partial`, `failed`, `cancelled`, `skipped` or `unknown`) are written. An `analysis`
without `endedAt` whose `updatedAt` is older than three touch intervals belonged to a process that
stopped during analysis. `runAnalysisPhase` (`src/run/status.ts`) reads it as `running`,
`stopped` or `ended`. Readers that predate the field ignore it.

`interrupted` with `signal` (`SIGINT`, `SIGTERM` or `SIGHUP`) is written by
the CLI's run command when that signal stops a live run outside post-run
analysis. It first prints one line saying it is stopping and refuses any further sandbox
create. It then kills the E2B sandboxes the run's `sandbox-receipts.ndjson` names, each sandbox
a create in flight reports as its id arrives, and each one E2B lists with the run's owner tags,
writes `reclaim-receipt.json` as `humanish reclaim` does, rewrites each run file that names one of
the run's raw sandbox ids with the marker and digest, as a finished run's publish does, and exits
128+n. The bundle is not finished: run.json keeps its last live flush, with
`outcome: { state: interrupted, ok: false, signal, at }` when the run had
flushed one, and status.json gets no `outcome`. A `running` record that stopped refreshing still reads as
interrupted once stale. A library caller of `runStudy` gets no signal handling. A
humanish older than this field rejects the state and falls back to the bundle's
own liveness.

It answers two questions the filesystem could not answer before: **which study**
a run belongs to, and **whether it is still alive**, including for runs an
agent launched (`run --json`) or that were detached, which previously wrote
nothing at all until they completed.

It is a derived index, not evidence. `run.json` remains the evidence-of-record;
`verify` never gates on `status.json`, nothing in it is a claim about what a
participant did, and when the two disagree the bundle wins. Fields that cannot be
rebuilt from `run.json`: `pid`, `startedAt`, `updatedAt`, `completedAt` and `sandboxes`, which
no bundle records, and, on a record written before `run.json` carried an
`outcome`, `outcome.ok` and `outcome.execution`. Fields are
public-safe by construction: no hostname and no user paths, because a run
directory may be shared.

`runLiveness` (`src/run/liveness.ts`) reads whether a run is alive and returns the liveness with
the basis for it. The first row that matches decides:

| Basis             | The run has                                                                                                                             | Reads as                                                                                                                                                               |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `outcome`         | a run.json with an `outcome`                                                                                                            | the outcome's `state`                                                                                                                                                  |
| `status`          | no outcome, and a status record that says `finished` or `interrupted`                                                                   | that state                                                                                                                                                             |
| `remote`          | no outcome, no run.json, no status record of the run's end, and a [remote run record](#remote-run-record) whose `copyPending` is `true` | `running` until the record's `deadline`, or with no readable `deadline`; `interrupted` from the deadline, or once the run's reclaim receipt records its sandboxes gone |
| `heartbeat`       | no outcome, and a `running` record whose `updatedAt` is within three touch intervals of now                                             | `running`                                                                                                                                                              |
| `stale-heartbeat` | no outcome, and a `running` record whose `updatedAt` is older, further in the future, or cannot be read                                 | `interrupted`                                                                                                                                                          |
| `bundle`          | no outcome and no well-formed status record that names it                                                                               | `interrupted` if a participant has not ended (`queued`, `preparing` or `running`), else `finished`                                                                     |

A dropped connection or a killed terminal leaves a `stale-heartbeat`, and so do a sleeping host
and a run directory copied from another machine, so that reading is a presumption and the basis
says so. `bundle` with `interrupted` is a presumption too.

`remote` is a presumption as well: it is read from this machine's clock and files, and no
provider is asked. `running` under `remote` means the run's evidence is on its runner and has not
been copied back; the run may still be going there or may have ended. `humanish observe --run
<id>` asks the runner, follows the run and copies it back. `interrupted` under `remote` means the
runner's time limit passed or a reclaim recorded the runner gone. A deadline is readable only as
an ISO time as `toISOString` writes one, and a pending record without one reads `running` until
it is copied back or reclaimed. The reclaim receipt counts only when it names the run, records at
least one sandbox and records every one of them `killed` or `already-gone`: reclaim writes the
receipt before its first kill, so one from a kill that failed leaves the run to its deadline. A
status record that says `finished` or `interrupted` decides before the remote record, since the
runner's own process wrote it. The remote record decides over a `running` one, which a copy
brought from the runner with the runner's pid and a heartbeat that stopped when it was copied.

`humanish runs`, `stats` and the TUI show the liveness as read. `review` and `verify` read only a
run whose run.json is here, so for a run that reads `remote` they report run.json missing until
`humanish observe --run <id>` copies the run back. `humanish runs --json` carries the basis as
`livenessBasis` on each run that has a display, and `humanish verify --json` as
`unfinished.basis`. The served Observer's `runtime.state`, `humanish analyze` and the TUI's Stop
each treat a `stale-heartbeat` differently, and
[shared states and their readers](../architecture/shared-states.md) says how and lists the
readers that still apply a rule of their own. `readRunStatus` (`src/run/status.ts`) reads one
status record this way; `tests/run/liveness.test.ts` fails when other production code names the
stale window.

`humanish runs` lists a run from its first status record. Before the run writes run.json, the
listing takes its `mode` from the record and `createdAt` from the record's `startedAt`, and
`humanish runs prune` ages it from that time. A record that says `finished` beside no run.json
gets no display: its evidence is gone.

Until its copy back, a remote run has no run.json here, and it is read by its remote run record
unless a status record of the run's end has arrived: a copy that stopped partway can bring
status.json before run.json. Read by its record, `humanish runs --json` lists it with
`mode: live`, since only a live run executes remotely, `createdAt` from the record's `startedAt`
(from a `running` status record's when the record has none, else `null`), `display.state`
`running` or `interrupted` and `livenessBasis: remote`. `humanish runs` then prints one more line
before its totals that names `humanish observe --run <id>` for the runs that read `running`.
`humanish stats` counts it as a live run by the same reading. The run index gives it the study its
record names, so the TUI lists it under that study. A record written before `study` names none,
and the TUI counts that run only among the runs with no study. A run with run.json here reads no remote
record, so it costs a listing no extra read; a run without one costs one read of remote.json,
one of `reclaim-receipt.json` when the record is pending, and in the run index one of status.json
before its cache.

## Remote Run Record

`humanish.remote-run.v1` is `remote.json` in the run directory of a remote run, which is the
default for a hosted computer-use study with a public app URL and for a live terminal study.
`humanish run` writes it on this machine once it has created the runner sandbox:
`{ schema, runId, provider: e2b | modal, route: computer-use | terminal, deadline, copyPending:
true, startedAt, study? }` (`pendingRemoteRecord` in `src/run/remote-record.ts`). `deadline` is
when the runner sandbox's time limit ends. `startedAt` is when this machine wrote the record.
`study` is `{ id, path?, origin? }`, the study file the run came from, as a status record writes
it, and is absent for a run that came from no study file. An older record has neither
`startedAt` nor `study`; a `study` without a non-empty string `id` reads as none. It holds no
credential and no raw sandbox id: the runner's id is its `runner` receipt in
`sandbox-receipts.ndjson`.

When every file has been copied back, the copy removes `copyPending`. When `humanish observe
--run` finds the runner gone, it removes `copyPending` and adds `lostInCopy`, the recordings that
never arrived. `humanish reclaim --run <id>` stops the runner and leaves the record as it is.

`readRemoteRecord` (`src/run/remote-record.ts`) reads the file as `none` (no file), `unreadable`
(not JSON, not an object, or another schema), `pending` or `copied`, and never throws. A record
with no `schema` reads as this one. A record written before `copyPending` existed reads as
`copied`, so a reader that needs the bundle also looks for run.json. These commands read it:

- `humanish runs`, `stats` and the TUI, for a run with no run.json here: a pending record gives
  the `remote` liveness basis above. An unreadable record reads as no record.
- `humanish observe --run <id>` reconnects to the runner of a pending record, or of a record with
  no run.json beside it, and finishes the copy. It leaves a run with an unreadable record to the
  Observer.
- `humanish runs prune` keeps a run whose record is pending, unreadable, or has no run.json beside
  it, as `not-copied-back`: an unreadable record may be a newer version's only pointer to its
  runner.
- `humanish verify` excuses each recording in `lostInCopy` and warns that it was lost.
- The TUI's Stop sends no signal for a run with a record in any state, since a status record
  beside one came from the runner. For a pending record it says to run
  `humanish observe --run <id>` and press Ctrl-C there, which stops the run and copies its
  evidence back before the runner is reclaimed, and that `humanish reclaim --run <id>` stops the
  runner at once and loses what has not been copied back.

## Run Index, Run Detail, And The Terminal Surface

Three derived projections that exist so a surface can list, classify and watch
runs without opening evidence for all of them. None is authoritative: `run.json`
remains the evidence-of-record, `verify` gates on none of these, and nothing in
them is a claim about what a participant did.

`humanish.run-index.v1` is the listing projection. One entry per run, read
cheapest-source-first: the `status.json` record, else the bundle, else the run
directory alone. A run with no run.json that reads `remote` (its remote run
record is pending and no status record records its end) is read from that
record first, as `derivedFrom: remote` with `mode: live`, the record's
`study` and `startedAt` and the `remote` liveness, again on every refresh, since
the clock and a reclaim receipt change it. `{ runId, derivedFrom: status | bundle | remote | directory, liveness,
mode?, pid?, study?, startedAt?, updatedAt?, completedAt?, verdict?, ok?,
failure?, participants?, estimatedCostUsd?, estimatedCostComplete?,
analysisCost?, durationMs?, analysis? }`. `analysis` is the status record's automatic analysis as
`runAnalysisPhase` reads it, `{ state: running | stopped | ended, startedAt, endedAt?, outcome? }`;
`humanish runs` and the TUI add `analyzing` or `analysis stopped` to the run's display from it, and
`humanish runs --json` carries it on each run. `ok` and `failure` (the first execution failure)
are the run's own outcome; `runDisplay` (`src/run/display.ts`) reads them with
`liveness` and `verdict`, so the TUI and `humanish stats` show a run with
`ok: false` as failed whatever its verdict. The point is cost: walking
every run tree and parsing every bundle measured 167ms on a 25-run project,
against 16ms cold and 2.8ms warm here, which is what makes a surface that
refreshes on a cadence affordable. `derivedFrom` is reported so a surprising row
can be traced to the file it came from. A run with receipts and no outcome is
`interrupted` (the shape a dropped connection leaves), and so is an
in-progress bundle reached without a status record, one that still holds a participant
as `queued`, `preparing` or `running`: there is no freshness to
judge, and nothing in it says the run finished. A bundle with an `outcome` reached
without a status record takes its liveness from `outcome.state`.

`estimatedCostUsd` is the participants-and-desktops figure from the status
record or bundle and excludes analysis. `estimatedCostComplete` says whether that
figure is whole, and is absent when the record does not say. `analysisCost`
covers the analysis: `{ requests, estimatedUsd, complete, providers }` for every
analysis attempt the run sent, read by the same reader as `humanish stats`, and
absent when the run sent none. Analysis is written after the status record, so
`analysisCost` is cached on a fingerprint of the run's analysis directories.

`humanish.run-detail.v1` is the watching projection, for one run. Who is in it
and what they are thinking: `{ runId, participants: [{ id, label, personaId?,
traits, status?, completionReason?, thought?, turns?, actions?, thoughts?,
estimatedCostUsd? }], observerPath?, automaticAnalysis? }`. It reads the actor trace from
`stream.liveActor` while a run is in flight and `stream.actor` once it has
finished, preferring the live one, so a single screen renders a run the whole
way through. A reasoning item still being written is skipped rather than quoted
half-finished, and the text is carried verbatim: a surface may wrap it, and
nothing paraphrases it. Unlike the index this does open the bundle, which is affordable
only because it is asked for the one run being watched.

`humanish.tui-result.v1` is what `humanish tui` emits when it refuses:
`{ schema, ok: false, error: { code, message } }` with `HUMANISH_TUI_REQUIRES_TTY`,
`HUMANISH_TUI_AGENT_SESSION`, `HUMANISH_TUI_UNSUPPORTED_NODE`, or
`HUMANISH_TUI_BUNDLE_MISSING`. `HUMANISH_TUI_AGENT_SESSION` is the one a TTY
check could not catch: `codex exec` allocates a PTY for the commands it runs, so
both streams are terminals and the surface used to open. A study watched an
agent move through the studies list and start a run it did not mean to start
(humanish/studies/handed-a-human-surface.yaml). The refusal names the environment variable
that identified the runner, so the reader can check the claim, and `--force` is
the escape for a person who really is at that keyboard. Every other
command is built for an agent to drive; this one takes the screen and waits for
a person, so a non-interactive stdin or stdout fails closed naming the commands
that do answer the question rather than rendering escape codes into a pipe.

## Run Cost Summary And Estimated Actor Cost

The computer-use (CUA) route surfaces an advisory, additive cost estimate. It is
never authoritative: every dollar figure is a rate-table multiply, labeled
"estimated (rates as of `<date>`)", and is never presented as a provider charge.
Three new `.v1` schema tags ship, all additive and optional so
`humanish.run-bundle.v1` stays v1 and every pre-existing bundle is byte-stable:

- `humanish.pricing.v1`: the operator-editable rate table in `src/run/pricing.ts`:
  dated per-model input/output USD-per-token rates and E2B CPU/GiB-second
  rates, each with a public pricing-page `source` and an `asOf`
  date. A prominent banner says these are estimates to update when providers
  change pricing. Model rates may carry a `cacheWriteUsdPerToken` (OpenAI 5.6+
  bills cache writes at 1.25x input as the total rate for written tokens) and a
  `longContext` tier (a per-request input threshold that re-prices the whole
  request; priced exactly only from the trace's per-request `turns` ledger;
  totals alone never re-tier, which errs toward under-estimating). Some
  entries are `placeholder: true` stand-ins (the legacy desktop helper's
  8-vCPU/8-GiB planning assumption); an operator must confirm them before trusting
  the magnitude; the flag propagates into every estimate so a stand-in is never
  mistaken for a live rate. An unknown model/desktop rate is declared absent
  (`estimatedCostUsd: null` + a `reason`), never guessed.
- `humanish.actor-estimated-cost.v1` (`ActorTrace.estimatedCost`, and from run bundle v4
  `streams[].liveActor.estimatedCost`, which the run writer prices from a running participant's
  usage rows before leaving them out of run.json): one participant's token-derived model cost, with `estimatedCostUsd` (or `null` + `reason`
  `no_rate_for_model`/`no_token_usage`/`account_billing_unknown`), `ratesAsOf`, `source`, `modelId`,
  optional `placeholder`, and a `breakdown`. `basis: aggregated_turns_base_rate` marks usage that
  arrived as turn totals, such as Codex `turn.completed`, priced at the base tier because no single
  request's size is known; the run summary's `model-tokens` line carries the same `basis`.
- `humanish.run-cost-summary.v1` (`RunBundle.cost`): the sum of every participant's
  `model-tokens` lines plus `desktop-minutes` lines. New independent CUA runs
  price each owned desktop separately; concurrent shared-world runs add one line per participant
  and a `laneId: subject` desktop line for a provisioned plane; older single aggregate
  lines remain readable.
  A desktop line's optional `desktop` object records `minutes`,
  `durationBasis: host-acquired-to-cleanup`, observed `resources` (`cpuCount`,
  `memoryMiB`), `resourceSource` (`e2b.getInfo`, or `modal.create` for the size humanish asked
  Modal for), and `usdPerSecond` when priceable.
  Failed metadata reads record `resourceUnavailableReason`; no resource guess is used.
  Resource metadata and missing/unsupported rates produce a null line. A kept or
  unconfirmed allocation adds `desktop_lifetime_incomplete` as a second null line.
  Live terminal-product runs emit the same summary: one `desktop-minutes` line for
  the shell sandbox (its acquired-to-cleanup span and its `e2b.getInfo` or `modal.create` size) and
  one `model-tokens` line for the Codex participant, priced from the model the route passed
  to Codex (`gpt-5.6-sol` unless the study declares one) with `basis:
  aggregated_turns_base_rate`, or `null` with `no_token_usage`. Older terminal bundles record
  `no_rate_for_model` (model `codex`). The terminal trace records the same `estimatedCost`. The sandbox line is not part of the
  terminal cost ledger, whose lines are checked against `caps.maxUsd`.

The summary follows the same null discipline as the terminal cost ledger above.
`estimatedTotalUsd` sums only the non-null `breakdown` lines and is `null` iff
every line is null (never coerced to `0`); a present-but-unpriceable line stays
in `breakdown` with `estimatedCostUsd: null` + a `reason` (it records that we
tried and could not price it) and contributes nothing. `fullyEstimated` is
`false` when any applicable line is null (the total is then a lower bound). A spend-free
live run has no lines and records `estimatedTotalUsd: 0` with `ratesAsOf: null`; verify
asks for a rates date only when a line is priced.
`placeholder` is true when any contributing rate is a stand-in; `ratesAsOf` is
the min (oldest) `asOf` across contributing rates. An aggregate is only as fresh
as its stalest input, so max would overclaim freshness (each `breakdown` line
keeps its own true `asOf`). `desktopMinutes` is a host-side
acquired-handle→cleanup span, excluding allocation/startup before handle acquisition.
It approximates E2B's server-side billed lifetime. Plan fees, credits, and negotiated
prices are excluded; unknown remaining lifetime makes `fullyEstimated` false.
Scripted-browser runs add a `laneId: subject` line for a provisioned clone.

```yaml
schema: humanish.run-cost-summary.v1
currency: usd
estimatedTotalUsd: 11.60167 # sum of KNOWN lines only; null iff every line null
ratesAsOf: "2026-08-01"
fullyEstimated: true # both breakdown lines are priced (no null line)
placeholder: true # a stand-in rate contributed
breakdown:
  - {
      kind: model-tokens,
      laneId: lane-01,
      modelId: computer-use-preview,
      estimatedCostUsd: 11.60,
      ratesAsOf: "2026-08-01",
      source: "openai.com/api/pricing",
    }
  - {
      kind: desktop-minutes,
      estimatedCostUsd: 0.00167,
      ratesAsOf: "2026-08-01",
      source: "…e2b.dev/pricing",
      placeholder: true,
    }
tokenUsage: { input: 3843523, output: 5869, total: 3849392 }
desktopMinutes: 1
note: "Estimated 11.60167 USD total…"
```

`verifyRun` asserts labeling and provenance, never magnitude. Absence passes
(fail-open on display): a bundle with no cost, a null estimate that carries a
`reason` and a null `ratesAsOf`, or a participant without `estimatedCost` verifies fine. A claimed number fails closed when it lacks its
`ratesAsOf` date or `source`, or when `estimatedTotalUsd` does not equal the
rounded sum of its non-null lines (a null line coerced to 0 is a mechanism
mismatch). A correctly-labeled huge estimate still passes. Cost is neither a
secret nor a share-blocker: its magnitude never affects `shareSafety`. A labeling
failure fails verify, which blocks sharing like any other failed check.

**Computer-use spend thresholds.** `caps.maxUsd` applies independently
to each participant. `caps.maxTotalUsd` shares an estimated model-spend ledger
across the study's participants. Either, both, or neither may be declared. Without a
shared threshold, N participants each have their own `maxUsd`; N × `maxUsd` is the sum
of those thresholds, not a guaranteed total spending ceiling.

The loop checks both thresholds after a model response reports usage, before
dispatching that response's actions, and again before each provider request,
the first included. The check before a request stops a participant whose
sibling crossed `maxTotalUsd` while it was acting or while its desktop was
starting. Neither check reserves the next request's worst-case cost. A request
already in flight, at most one per running participant, can exceed these
estimates. These thresholds are not hard provider billing caps and exclude
desktop and target-app charges.

A capped session sends a further request only while every earlier request's
usage is known or bounded:

- A reply without complete usage, or a provider that reports a dispatch whose
  usage it could not return (`interactionUsageIncomplete`), stops the session
  before its next request with `harness_error`, `stopCause: usage_unreported`,
  and the label “provider usage unavailable”. The reply's own actions still
  run, and a reply that ends the session ends it normally.
- A request lost without a reply (it stalled, or the OpenAI provider's
  transport threw) is booked at its worst case before it is sent again: the
  latest reported request's input at the model's highest input rate plus
  `actor.maxOutputTokens` at its output rate, both from `src/run/pricing.ts`.
  The reply to the resent request replaces that input with its own. The
  request is sent again only when the estimate with that charge stays within
  `maxUsd` and the study budget. Otherwise the session ends `budget_reached`
  with the crossed threshold, and the reason counts the booked worst case.
- Without `maxOutputTokens` a lost request has no bound, so it is not sent
  again: the session stops with `stopCause: usage_unreported`.
- A streaming provider (`gemini-live-1`) may send up to 12 consecutive
  tool-response requests marked `providerRequestPending` inside one open
  server turn before combined `usageMetadata` arrives. Spend thresholds are
  evaluated as soon as that combined usage lands; if a 13th reply arrives
  without usage, its own actions run and the session stops before dispatching
  a 13th tool response with `stopCause: usage_unreported`, and closing
  mid-chain marks `interactionUsageIncomplete: true`.

The trace records `interactionUsageIncomplete: true` whenever a request's usage
is unknown, booked or not. The booked worst case counts toward the thresholds
only; `tokenUsage` and the cost summary keep the reported usage.

Crossing `maxUsd` ends `budget_reached` / `incomplete`, including when no
material action has executed. The recorded reason distinguishes prior progress
from no material progress; a harness budget stop is not participant abandonment.
Crossing the shared study threshold ends `budget_reached` / `incomplete`. Each
sibling participant stops before it sends its next request; one with a request
in flight stops when that reply arrives, before its actions run. Reaching a
threshold is not proof of task completion.

An absent threshold is uncapped. A zero threshold can still permit a paid model
request before reported usage trips it; `maxUsd: 0` is not a no-provider-call
mode. Use the keyless `humanish run first-run` preview or an explicit
`humanish run <study> --dry-run` for a path without provider calls. A declared
threshold on a model `src/run/pricing.ts` cannot price is refused at preflight
(`HUMANISH_COMPUTER_USE_UNPRICED_CAP`, or `HUMANISH_SHARED_WORLD_UNPRICED_CAP` on a
shared-world study) before sandbox allocation. This rate-availability
check is separate from the spend checks during the session.

Library callers can make a capped session stricter by composing it from the loop and the default
provider:

```ts
import { createOpenAiResponsesProvider, defaultRedactionHooks, runComputerUseLoop } from "humanish";

// Without singleDispatch the provider may resend a request whose spend is unknown.
const provider = createOpenAiResponsesProvider({ apiKey, model, singleDispatch: true });
let result;
try {
  result = await runComputerUseLoop({
    instructions,
    persona,
    executor,
    timeoutMs,
    provider,
    redaction: defaultRedactionHooks,
    now: Date.now,
    maxUsd,
    estimateTurnCostUsd,
    requireReportedUsageForSpendCap: true,
  });
} finally {
  await provider.close?.();
}
```

`requireReportedUsageForSpendCap` applies together with `maxUsd` or `overRunBudget`. No built-in
route enables this policy. With it, a reply that returns missing or partial usage is not acted
on, and any failed or stalled request stops the session; both stop with `harness_error`,
`stopCause: usage_unreported`, and the label “provider usage unavailable.” It is not recorded as a
crossed threshold. `singleDispatch: true` disables the OpenAI adapter's HTTP and
policy-negotiation retries, so each turn makes at most one request.
This composition replaces `runCuaActorSession`, which set `singleDispatch` itself and was removed
in 0.107.0. Unlike `runCuaActorSession`, it attaches no `trace.estimatedCost` for an injected
account-billed provider. The loop cancels its owned request signal when a
request ends or its timeout wins; injected providers must honor cancellation
and remain responsible for their own internal dispatch. Known usage remains in
the trace alongside an explicit unknown. Reported zero input and output counts
remain valid zero usage. An explicitly incomplete provider response retains its
original interruption cause first, with any missing usage still recorded as
unknown.

These computer-use rules do not replace the terminal route's separate
`caps` cost-ledger and product-spend rules described above.

## Affordance Use

`humanish.affordance-use.v1` (additive `ActorTrace.affordanceUse`) records which
kind of route an actor took, per dispatched action, as counts by class:

| Class              | What it covers                                                                                                |
| ------------------ | ------------------------------------------------------------------------------------------------------------- |
| `pointer`          | click, double-, triple-click, mouse down and up, drag, scroll: interaction with what is rendered              |
| `keyboard`         | typed text, key presses and held keys into the page                                                           |
| `speech`           | spoken input from a `speak` action                                                                            |
| `url-navigation`   | typing a URL (the `nav` subset); a human affordance, see below                                                |
| `script-execution` | a `javascript:` or `data:` URL; not a human affordance                                                        |
| `devtools`         | developer tooling opened by keyboard chord                                                                    |
| `browser-internal` | `chrome://`, `about:`, `view-source:`, `devtools:`, `file:`, `edge:`, `brave:` (the browser, not the product) |
| `observation`      | screenshots, waits, bare pointer moves, pointer reads, zooms: the actor looking rather than acting            |

`counts` omits classes that never occurred; `total` is the denominator for any
rate; `shortcutTotal` rolls up `script-execution` + `devtools` +
`browser-internal`, and a value of `0` is a meaningful result rather than an
absence.

Direct URL navigation is deliberately its own class and is grouped with the
naturalistic classes, not with script execution: `load(url)` appears in 99.4% of
2,337 real human web demonstrations, so address-bar use is ordinary human
behavior and classifying it as a shortcut would make an ordinary human participant look
unfaithful. See [`docs/principles/actor-fidelity.md`](../principles/actor-fidelity.md)
for the evidence and the scoping of what a fidelity claim can mean.

The record carries a class and at most a scheme-shaped signal (`javascript:`,
`https:`, a devtools chord), never the typed text, which can be a password, a
session token, or an identifying URL path. Classification runs at dispatch
because the text exists only there: the trace's own action label deliberately
renders `type [N chars]`.

The harness states no verdict about a class. Whether an affordance invalidates a
study depends on the population that study declares, which is product semantics
and belongs to the adopter's scorer. That scorer already receives the full trace,
so `affordanceUse` needs no extra wiring to reach it. Present on computer-use participants
that dispatched at least one action; absent elsewhere and on every pre-existing
bundle, and its absence is tolerated by verify.

## Library options

`runStudy(config, options)` checks its `RunStudyOptions` against the study's route before anything
runs. A refusal comes back in the route's own result envelope, with no run directory, receipt or
sandbox. 0.109.0 removed the 0.107 names (`runLab`, `RunLabOptions`, `parseLabConfig`,
`LAB_CONFIG_SCHEMA`, `LabConfig`, the `Lab*` result and event types, the nine `Cua*` loop types,
`CuaAdmissionLimitError` and `BrowserLabScoringContext`), which 0.108.0 kept as deprecated aliases.

| Option                                   | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Routes                                                                                                                                                                  |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `env`                                    | Keys and subject env for the run. Defaults to `process.env`                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | all                                                                                                                                                                     |
| `scorer`                                 | An `AdapterScorerModule` (`score`, `deriveFeedback`, and `deriveArtifacts` on browser routes) over the finished evidence. A scorer written for one context passes through `browserScorer` or `terminalScorer`                                                                                                                                                                                                                                                                                                                            | computer use, shared world, terminal                                                                                                                                    |
| `createProvider(ctx)`                    | The participant's brain. `ctx` is `ProviderContext`: `config`, `participant { id, index, count }` and `executor`                                                                                                                                                                                                                                                                                                                                                                                                                         | computer use: E2B, local VM or in process                                                                                                                               |
| `inProcess.executor({ config, appUrl })` | Drives an `app-url` or `local-app` subject in process, one participant. Requires `createProvider`                                                                                                                                                                                                                                                                                                                                                                                                                                        | computer use                                                                                                                                                            |
| `prepareDesktop(desktop, target)`        | Runs on an E2B sandbox before provisioning. `target` is `{ kind: "subject" }` or `{ kind: "participant", participant }`                                                                                                                                                                                                                                                                                                                                                                                                                  | computer use on E2B (each participant); shared world (provisioned: the subject, then each participant; external-public: each participant); scripted clone (the subject) |
| `onEvent(event)`                         | Observes `StudyEvent`s, below                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | all                                                                                                                                                                     |
| `onStream(event)`                        | Awaited. `ready` after a participant's live stream starts; its `url` carries an auth key and must never be persisted. `ended` after the participant's sandbox is gone. A rejected `ready` becomes a run warning; an `ended` rejection is swallowed. Each event carries `participantId`, `recordId` (the id of this participant's entry in `run.json` `simulations[]`, such as `sim-001`, which `streams[].simId` also holds) and `streamId`; `ready` adds `sandboxId` and `url`. 0.109.0 removed `simId`, the older name for `recordId`. | computer use and shared world on E2B                                                                                                                                    |
| `analysisSignal`                         | Cancels post-run analysis only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | routes with post-run analysis                                                                                                                                           |
| `onObserverReady(observer)`              | Awaited before any participant desktop exists                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | live computer use; live shared world, where the provisioned subject sandbox is already billed                                                                           |
| `rerun.participantIds`                   | Participants to rerun from `rerun.sourceRunId`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | computer use                                                                                                                                                            |

`StudyEvent` has four types:

- `plan`: the participants (`id`, `persona`, `device`, `instructionDigest`) before any sandbox
  or provider call. Computer use only; the other routes gain it later.
- `subject-phase`: a provisioning boundary with `target`, `name`, `message`, `at`, and `ok` and
  `durationMs` on completed phases. Computer use sends a participant target, shared world the
  subject.
- `analysis-started` and `analysis-finished`, around post-run analysis. `analysis-finished`
  fires after success, failure and cancellation. Neither fires for a run where no participant's
  session started, such as one whose E2B key was refused before a desktop existed. A session that
  started and then threw counts as started. That run's analysis outcome is still recorded.

`onEvent` is never awaited, and it changes no output: subject phases still print to stderr. A
throw or a rejected promise becomes a redacted run warning.

Refusals:

- `HUMANISH_STUDY_OPTION_UNSUPPORTED`: the route cannot honor the option, for example `scorer` on
  a preview or scripted study, `createProvider` off computer use, or `prepareDesktop` where no E2B
  desktop exists. The message names the option and the route. The same code refuses a field
  `RunStudyOptions` no longer has (below); that message names the field and where its job went.
- `HUMANISH_STUDY_V2_UNSUPPORTED`: the config is `humanish.lab.v2`, or it still sets a
  `StudyConfig` field of humanish 0.110 that 0.111.0 renamed: `actors`, a `scenario` object,
  `execution.caps`, `subject.topology`, `personas`, or `count`, `lanes`, `roster` or `laneFocus` on
  `actor`. The message names each one's v3 field. The
  planners read only the v3 fields, so a budget left in `execution.caps` would otherwise run
  uncapped.
- `HUMANISH_STUDY_TYPING_UNSUPPORTED`: the config sets `actor.typing` on the terminal, scripted
  or preview route, whose participants never read the computer-use prompt. `parseStudy` refuses
  the same file with `HUMANISH_STUDY_INVALID`.
- `HUMANISH_STUDY_INVALID`: the config has no `actor` object, or its `route` is missing or is not
  the route its subject and actor take. The message is the one `parseStudy` gives.

`runStudy` checks the config before the options, so a config refusal comes first.

`rerun.laneIds`, the older name of `rerun.participantIds`, was removed in 0.107.0. A caller that
still passes it is refused with `HUMANISH_STUDY_OPTION_UNSUPPORTED`; use `rerun.participantIds`.

The route hook bags (`cuaHooks`, `scriptedHooks`, `terminalHooks`, `sharedWorldHooks`,
`automaticAnalysis`) were removed from `RunStudyOptions`, with the hook bag types and the four route
runners that took them (`runCuaActorStudy`, `runScriptedBrowserStudy`, `runTerminalProductStudy`,
`runConcurrentSharedWorld`). `lab` and `scorerProvenance` are set only by the humanish CLI. A
JavaScript caller that passes any of these fields is refused before anything runs. Where each
bag field's job went:

| Removed field                                                                                      | Use                  |
| -------------------------------------------------------------------------------------------------- | -------------------- |
| `score`, `deriveFeedback` on `cuaHooks`, `sharedWorldHooks` or `terminalHooks`                     | `scorer`             |
| `deriveArtifacts` on `cuaHooks` or `sharedWorldHooks`                                              | `scorer`             |
| `cuaHooks.buildProvider`                                                                           | `createProvider`     |
| `cuaHooks.buildExecutor`                                                                           | `inProcess.executor` |
| `prepareDesktop` on `cuaHooks`, `scriptedHooks` or `sharedWorldHooks`                              | `prepareDesktop`     |
| `cuaHooks.onPreflight`; `onPhase` on `cuaHooks` or `sharedWorldHooks`; `automaticAnalysis.onStart` | `onEvent`            |
| `onRuntimeStreamReady`, `onRuntimeStreamEnded` on `cuaHooks` or `sharedWorldHooks`                 | `onStream`           |
| `automaticAnalysis.deps.signal`                                                                    | `analysisSignal`     |
| `env` on any bag                                                                                   | `env`                |
| `cuaHooks.createDesktopLane`                                                                       | none                 |

`cuaHooks.createDesktopLane` has no replacement: a run's desktop is E2B, the local VM or in
process. The bags' other fields were test seams with no public replacement. `scorer` keeps the
route-specific verdict rules in the next section.

0.107.0 also removed these exports from `humanish`. A removed function no longer warns; an import
of it fails.

| Removed export                                                                                                                                 | Use                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runDryRun`, `RunOptions`, `RunResult`                                                                                                         | `runStudy(config, options)` on a `this-repo` study; its result is `StudyResult<"preview">`                                                                                                                                                                                                                                                     |
| `runCuaActorSession`                                                                                                                           | `runComputerUseLoop` with `createOpenAiResponsesProvider({ singleDispatch: true })`, `redaction: defaultRedactionHooks` and `now: Date.now`, which `runCuaActorSession` defaulted (the composition above). A caller that passed `desktop` and `executorOptions` writes its own `ComputerUseExecutor`: the E2B desktop executor is not exported |
| `CuaActorStudyResult`, `ScriptedBrowserStudyResult`, `TerminalProductStudyResult`, `ConcurrentSharedWorldStudyResult`                          | `StudyResult<"computer-use">`, `StudyResult<"scripted">`, `StudyResult<"terminal">`, `StudyResult<"shared-world">`                                                                                                                                                                                                                             |
| `SubjectPhaseEvent`                                                                                                                            | the `subject-phase` `StudyEvent` through `onEvent`. Its `type` is `"subject-phase"`; the phase that was `type` is `name`, and `target` is `{ kind: "subject" }` or `{ kind: "participant", participant }`. `message`, `at`, `ok` and `durationMs` are unchanged                                                                                |
| `StudyOutcome.backend`, `LabBackend`                                                                                                           | `outcome.route`                                                                                                                                                                                                                                                                                                                                |
| `selectLabBackend`, the `routesTo*` predicates, `actorResolvesToTerminal`                                                                      | `routeOf(config)`                                                                                                                                                                                                                                                                                                                              |
| `resolveStudyDryRun`                                                                                                                           | `RunStudyOptions.dryRun`; without it, `mode` decides                                                                                                                                                                                                                                                                                           |
| `cuaLaneCount`                                                                                                                                 | the `plan` `StudyEvent`, which lists every participant                                                                                                                                                                                                                                                                                         |
| `resolveSeatUrl`                                                                                                                               | `parseStudy`, which refuses a participant entry that is not same-origin loopback; build the URL with `new URL(entry, serveUrl)`                                                                                                                                                                                                                |
| `cuaLaneValidationReason`, `sharedWorldValidationReason`, `concurrentSharedWorldValidationReason`, `externalPublicSharedWorldValidationReason` | `parseStudy`, which returns the same reason                                                                                                                                                                                                                                                                                                    |
| `MAX_CUA_LANES`                                                                                                                                | none; `parseStudy` refuses a roster of more than 100 participants                                                                                                                                                                                                                                                                              |

## Product-Adapter Extension Seam

The terminal-product and browser/computer-use routes let an adopter attach
product-specific scoring + feedback as a thin in-repo extension without forking
core. The seam is `RunStudyOptions.scorer`, an `AdapterScorerModule`, for terminal-product,
computer-use and shared-world runs; the CLI loads the same module with `--scorer`. This is never a built-in product scorer (the adopter's scorecard
lives in the adopter's repo).

Three product-agnostic carriers keep core's nouns closed while letting the adapter
record its own:

- **Adapter score** (`humanish.adapter-score.v1`, `RunBundle.adapterScore`).
  A namespaced summary the adapter's `score` hook returns: `{ schema, namespace,
  status, score, summary, data? }`. Core never reads `data`, where the adopter's
  component rubric rides; `namespace` (an adopter slug) scopes the whole
  record so a future inert-field audit never misfires.
- **Namespaced product-noun block** (`RunFeedbackCandidate.adapter`). The
  adapter's `deriveFeedback` hook returns feedback candidates that satisfy core's
  feedback-candidate shape; product-specific concepts (public CLI/product command
  observed, hosted product success-or-blocker, feedback id/draft, media/job/asset
  ids, explicit no-media/no-provider-spend proof, defection/friction risk) are
  recorded only under `adapter: { namespace, data }`, never as core enums. Core
  validates the shape (a non-empty `namespace` + a `data` record); the keys inside
  `data` are the adapter's.
- **Adapter artifacts** (`humanish.adapter-artifact.v1`,
  `RunBundle.adapterArtifacts[]`). A namespaced list of local relative artifact
  references the adapter's `deriveArtifacts` hook returns after writing
  product/state proof files under the ignored run directory. Core validates only
  schema/namespace/label/path/kind/note and local-path safety, Observer links the
  artifacts, and `verifyRun` fails closed if a referenced file is missing.

```yaml
# RunBundle.adapterScore (namespaced; data is the adopter's, core never reads it)
schema: humanish.adapter-score.v1
namespace: adopter-slug
status: pass
score: 88
summary: Product study scored by the adopter's own rubric.
data: { productRubric: { discovery: 1, firstImage: 1 }, hostedProductSucceeded: true }
```

```yaml
# RunFeedbackCandidate.adapter — product nouns stay NON-core under the namespace
adapter:
  namespace: adopter-slug
  data:
    publicCommandObserved: "product generate --prompt '…'"
    hostedProductOutcome: success
    feedbackId: null
    mediaJobIds: []
    noMediaSpendProof: { mediaUsd: null, providerUsd: 0 }
    defectionFrictionRisk: low
```

```yaml
# RunBundle.adapterArtifacts — product/state proof payloads stay adapter-owned
- schema: humanish.adapter-artifact.v1
  namespace: adopter-slug
  label: Product state readback
  path: adapter/product-state-readback.json
  kind: state
  note: Adapter-owned product/state proof.
```

Acceptance semantics are route-specific:

- Terminal-product runs keep the mission-based `review` verdict unchanged for a
  library `scorer`; the adapter score is additive. A config-declared scorer
  (`--scorer` or the study's `review.scorer.ref`) that returns `status: fail`,
  throws, or returns a malformed score turns a pass-like verdict into `fail` and
  fails the run result.
- Browser/computer-use runs treat `adapterScore.status: fail` as product-red:
  the bundle keeps the adapter score, `review.verdict` becomes `fail` when it
  was pass-like, a generic adapter gap is appended, and the route result returns
  `ok: false`. This closes the false-positive class where a generic actor reaches
  a terminal session but an adopter scorer finds no product-visible completion
  evidence.

The `e2b-terminal` substrate is added to `RunFeedbackCandidate.substrate` so a
terminal-agent candidate names the substrate it ran on; browser candidates use
the existing `e2b-desktop` substrate. The routes invoke hooks over fully-assembled,
redacted evidence (`TerminalProductScoringContext` or
`BrowserScoringContext`: `bundle`, runtime-only `runDir`, the run identifiers
`studyId` and `runId`, actor and route metadata; all exported public types; 0.109.0
renamed the context's `labId` to `studyId`), scrub+redact returned
payloads, and drop any malformed score, candidate, or artifact reference with a
warning so a bad extension never poisons a verifiable bundle. On the terminal
route the context also carries `transcript`: the full normalized session
transcript, source-scrubbed then shape-redacted and byte-identical to the
persisted `terminal-transcript.txt` (the trace's `transcriptTail` is a ~2KB
projection of it), so an adopter rubric can find command-tier evidence anywhere
in the session, including outside the tail window. Default behavior
(no hook) is unchanged. `verifyRun` re-checks the surviving shapes fail-closed,
including existence for referenced adapter artifacts.

## Evidence Streams

Reserved: `humanish.evidence-stream.v1` has never shipped as a standalone
schema, and streams are not standalone artifacts. They are the `streams` array
inside the run bundle (`humanish.run-bundle.v4`), normalizing UI, browser, terminal, TUI,
code-agent UI, artifact, and summary streams, each with transport, terminal
tail, completion, meaningful-use verdicts, and artifact pointers. See
[`run-bundle.md`](run-bundle.md#completion-and-meaningful-use-verdicts) for
the stream shape, the meaningful-use rubric, and hard-failure rules.

## Review

Review summarizes whether evidence supports the claim. It does not replace
verification or maintainer acceptance.

`verdict` is what the participants experienced, collapsed to one word. Whether
the run passed also reads `run.json`'s `outcome.ok` ([Run Outcome](run-bundle.md#run-outcome)):
a run whose execution failed shows as failed beside a `pass` verdict. `participants.reachedGoal` retains the count of
recorded successful sessions; it is not an independent adjudication of their
claims. A computer-use session that passed at its scheduled end or session cap
counts there only when its participant declared `reached`; otherwise it counts
in `participants.ranUntilEnd`, present when above 0. Bundles written before
`ranUntilEnd` existed counted it in `reachedGoal`, and a re-read keeps that
count. Computer-use review and Observer labels distinguish a participant's
reported completion from a recorded `stopWhen` or dwell condition match, and
from a pass at a clock end without a declared reach. A
condition match establishes that condition, not every aspect of the mission.
Missing or malformed completion evidence is labeled unavailable. Other actor
routes retain their own completion semantics. Re-reading a historical review
refreshes these labels without rewriting the original bundle or actor trace.
Share-safety verification does not establish task success.

Core-owned fields:

- `schema`
- `verdict`
- `summary`
- `gaps`

Adapter-owned fields:

- vocabulary labels
- milestone names
- product-specific gap language

Synthetic fixture:

```yaml
schema: humanish.review.v1
verdict: contract_proof_only
summary: Synthetic dry-run proves bundle shape, not product behavior.
gaps:
  - Live product behavior was not exercised.
```

## Verification

Verification checks bundles and evidence pointers. It fails closed when schema,
redaction, or artifacts are missing.

Core-owned fields:

- `schema`
- `ok`
- `run`
- `bundlePath`
- check names
- check booleans
- `warnings` (advisory postures, e.g. raw screenshots; never flip `ok`). An
  entry starting with `RUN_NOT_FINISHED` means the run did not finish; see
  [run-bundle.md](run-bundle.md#verify-result-share-safety).
- machine-readable error codes

Adapter-owned fields:

- optional target-specific checks
- acceptance proof commands
- coverage-specific check names

Synthetic fixture:

```yaml
schema: humanish.verify-result.v1
ok: true
run: synthetic-run-bundle-2026-06-02t10-00-00-000z-proof
bundlePath: .humanish/runs/synthetic-run-bundle-2026-06-02t10-00-00-000z-proof/run.json
checks:
  - name: run.json exists
    ok: true
    message: run.json is present
  - name: redaction passed
    ok: true
    message: redaction passed
shareSafety:
  status: share_ready
  reasons: []
```

## Policy

Policy names boundaries before an actor runs or feedback is promoted.
`humanish.policy.v1` exists today only as an adapter fixture shape
(`adapters/fixtures/`); the engine does not validate it. `humanish init`
scaffolds no policy files.

Core-owned fields:

- `schema`
- policy kind
- default action
- validation outcome
- redaction status
- no-secret-value persistence rules

Adapter-owned fields:

- allowed env var names
- allowed public hosts
- app-specific credential manifest
- network allowlist
- scenario-specific authority

Synthetic fixture:

```yaml
schema: humanish.policy.v1
kind: public-safety
default: deny_sensitive_material
deny:
  - pii
  - phi
  - secrets
  - tokens
  - raw_private_transcripts
  - private_screenshots
allow:
  - synthetic_personas
  - synthetic_fixtures
  - env_var_names
credentialManifest:
  - envName: OPENAI_API_KEY
    valuePersisted: false
network:
  default: local_only
  allowedHosts:
    - localhost
```

## Feedback

Feedback turns verified evidence into public-safe issue draft material. The
default public CLI prints issue text or a prefilled URL; it does not mutate
GitHub.

Core-owned fields:

- `schema`
- run/source/evidence pointers
- redaction status
- idempotency key
- proposed next state
- failure owner enum
- public issue eligibility gates

Adapter-owned fields:

- adapter id
- scenario id
- persona id
- expected/actual language
- target-specific reproduction steps
- acceptance proof commands

Synthetic fixture:

```yaml
schema: humanish.feedback.v1
run_id: synthetic-run-bundle-2026-06-02t10-00-00-000z-proof
adapter_id: synthetic-cli-adapter
scenario_id: first-run-smoke
persona_id: synthetic-maintainer
actor: synthetic-dry-run
substrate: local-filesystem
failure_owner: harness
summary: Synthetic user needed clearer verification instructions.
expected: Verification command is visible and public-safe.
actual: Dry-run review noted missing live behavior proof.
source_bundle: .humanish/runs/synthetic-run-bundle-2026-06-02t10-00-00-000z-proof/run.json
evidence:
  - path: .humanish/runs/synthetic-run-bundle-2026-06-02t10-00-00-000z-proof/review.md
    kind: review
    note: Public-safe synthetic review.
redaction:
  status: passed
  notes: Synthetic fixture only.
idempotency_key: synthetic-cli-adapter:first-run-smoke:verification-instructions
proposed_next_state: watch
acceptance_proof:
  - pnpm humanish -- verify --run latest --json
```

## Contract Stop Conditions

Do not promote a contract fixture when:

- it needs private artifact data to make sense;
- it contains credential values instead of env var names;
- it embeds raw hosted stream URLs or auth-bearing links;
- it uses product-specific private nouns in a core-owned schema;
- it implies GitHub mutation without explicit maintainer authority;
- it cannot be proven with `git diff --check` and public-surface scanning.
