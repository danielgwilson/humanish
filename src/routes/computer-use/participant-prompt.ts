// The prompt one computer-use participant reads: persona, device and surface lines, the mission,
// the typing paragraph, the task goals, the per-participant focus and the closing-line directive.
// withInboxMission adds the email inbox at run time. Shared by the computer-use and concurrent
// shared-world routes.

import type { ActorPersonaRef } from "../../actors/contract.js";
import { recipientInboxUrl } from "../../comms/capture-surface.js";
import { digestText } from "../../evidence/redaction.js";
import type { DevicePreset } from "../../study/device-presets.js";
import {
  personaBrief,
  personaToDirectives,
  renderPersonaPromptSection,
  type ResolvedPersona,
} from "../../study/persona.js";
import { renderTaskPrompt, type StudyTask } from "../../study/tasks.js";
import type { DesktopParticipantRun } from "./types.js";

// The missions a participant reads when its study names none. Each frames the participant as a
// person using the app: told it is testing or being watched, a participant acts as a tester
// whatever its persona says (docs/principles/actor-fidelity.md). The default names two ends for
// the sitting. A mission that only says to do what one came to do ends after the first action on
// a work tool, and one that only asks for a decision about the app ends after the first round of
// a game. Getting what one came for and knowing whether one would come back covers both.
export const DEFAULT_MISSION =
  "You are trying a web app for the first time, on your own device and in your own time. The browser is already open at it. Use it the way you actually would, for a real first sitting: long enough to get what you came for and to know whether you would come back. Then stop. Stop sooner if you would give up.";

// The paragraph on typing every computer-use and shared-world participant reads after its mission,
// unless the study sets actor.typing. Simulated users write longer, more polite turns than people
// and give everything up front (Mind the Sim2Real Gap, arXiv 2603.11245); with this paragraph,
// participants' chat turns moved close to people's. It names chat and search and nothing else: a
// first wording that covered any message also shortened the entries participants wrote to keep,
// so a defect that needs a long entry went unreached, and it shortened their closing reports.
export const DEFAULT_TYPING =
  "When you type into a chat or a search box in the app, type as this person would at their own keyboard when nobody is grading them. People type little there: a few plain words, often without a greeting or a thank-you, one thing at a time, and only as much of a search as it takes for the result to show up. Anything else you write in the app (a task, a note, a post, an answer on a form) is as long as this person would really make it.";

/** The mission of a shared-world participant whose study names none. */
export const SHARED_WORLD_MISSION =
  "You are one of many people using a shared web app at the same time. The browser is already open at it. Do your part, then stop.";

/**
 * The participant's outcome as one fixed first line of its last message. The
 * free-text computer-use provider has no schema to fill; a fixed line is the next best thing, and
 * the loop reads it into the trace's declaredOutcome. Each label is defined so a participant that
 * finished evaluating a broken app or relied on a workaround does not mark it reached. Prompt-only
 * control is weak in general, so adherence is measured (declaredOutcome present or absent on the
 * trace) and the regex over the paragraph stays as the fallback when the line is missing. This is
 * a report format, deliberately not a behavioural instruction: it says how to label the ending,
 * never how to act.
 */
export const CLOSING_LINE_DIRECTIVE =
  "When you stop, make the FIRST line of your last message exactly one of these three, on its own line: " +
  "REACHED THE GOAL. / DID NOT REACH THE GOAL. / BLOCKED. " +
  "REACHED THE GOAL means you completed what you came to do cleanly without a blocking defect or workaround and would keep using the app for it. " +
  "DID NOT REACH THE GOAL means a defect, lost work, or repeated friction forced a workaround or made you stop without keeping the app, even if you finished evaluating it. " +
  "BLOCKED means something prevented you from even trying the core task. " +
  "Then, from the next line, say what you did, what confused you, and where you hesitated.";

/** The persona id a computer-use participant gets when neither it nor its actor names one. */
export const FALLBACK_PERSONA_ID = "cua-operator";

/** Compose one participant's actor prompt: persona line + device line + mission + typing paragraph
 *  + tasks + per-participant steer + closing line. */
export function composeParticipantInstructions(args: {
  mission: string;
  /** The study's `actor.typing`: absent means DEFAULT_TYPING (none on a desktop-cli surface),
   *  `false` leaves the paragraph out, and a string replaces it. It follows the mission. */
  typing?: string | false;
  persona?: string;
  instruction?: string;
  /** The study's declared protocol. Only the participant-facing `goal` halves are rendered
   *  into the prompt; the `success` criteria never appear here. */
  tasks?: readonly StudyTask[];
  device: { name: string; preset: DevicePreset };
  /** The compiled persona for `args.persona`, when its committed file resolved. Supplying it
   *  makes the persona shape behavior: its traits become directives in the prompt and land in
   *  traitsApplied, instead of appearing as a bare `Persona: <id>.` label. Absent (unsafe id,
   *  no committed file, unparseable YAML) keeps the fallback: the bare line and an empty
   *  traitsApplied, never fabricated traits. Resolved by the caller so this stays pure. */
  resolvedPersona?: ResolvedPersona;
  /**
   * desktop-cli: the surface under study is a terminal window, not a page. Said plainly
   * because a participant whose every prior world was a browser will look for one, and because a
   * capability nobody declares is one the recording cannot later be read against. It states that a
   * terminal is open and does not say what to type in it: naming commands would answer the question the
   * study is asking.
   */
  surface?: "desktop-cli";
}): {
  instructions: string;
  persona: ActorPersonaRef;
  /** The paragraph on typing the instructions carry after the mission, or `false` for none. The
   *  routes record this value, so the record and the prompt cannot disagree. */
  typing: string | false;
} {
  const { name, preset } = args.device;
  const deviceLine = preset.isMobile
    ? `You are a mobile user on a ${name} device (${preset.width}x${preset.height} @${preset.deviceScaleFactor}x). Expect a mobile/touch layout.`
    : `You are a desktop user (${name}, ${preset.width}x${preset.height}).`;
  // The protocol as the participant reads it: numbered goals, nothing else. The success criteria
  // are the researcher's instrument and must never reach this prompt: a persona told how it will
  // be measured optimizes for the measurement instead of using the product (src/study/tasks.ts).
  const taskLines = renderTaskPrompt(args.tasks ?? []);
  // A resolved persona contributes its compiled directives (friction tolerance, skill bias,
  // accessibility behavior, constraints) through the same persona.ts compiler the terminal route
  // uses, so one persona file means one behavior across every route.
  const personaLine = args.resolvedPersona
    ? renderPersonaPromptSection(args.resolvedPersona)
    : args.persona
      ? `Persona: ${args.persona}.`
      : undefined;
  const traitsApplied = args.resolvedPersona
    ? personaToDirectives(args.resolvedPersona).traitsApplied
    : [];
  const surfaceLine =
    args.surface === "desktop-cli"
      ? "A terminal window is already open on this desktop, and there is a terminal in the dock at the bottom of the screen if you want another. Everything you need is on this machine; there is no browser task here."
      : undefined;
  // A participant at a terminal types commands, which the paragraph is not about; a study that
  // wants one there sets actor.typing.
  const typing = args.typing ?? (args.surface === "desktop-cli" ? false : DEFAULT_TYPING);
  const parts = [
    personaLine,
    deviceLine,
    surfaceLine,
    args.mission,
    typing,
    taskLines,
    args.instruction ? `Your focus: ${args.instruction}` : undefined,
    CLOSING_LINE_DIRECTIVE,
  ].filter((part): part is string => Boolean(part));
  const instructions = parts.join("\n\n");
  return {
    instructions,
    persona: {
      id: args.persona ?? FALLBACK_PERSONA_ID,
      traitsApplied,
      ...(args.resolvedPersona ? { brief: personaBrief(args.resolvedPersona) } : {}),
      promptDigest: digestText(instructions, 16),
    },
    typing,
  };
}

/** Runtime-inject the persona inbox instruction into a participant's prompt. The inbox URL is a
 *  runtime loopback/getHost address (not secret), so, mirroring the lobby-code runtime injection, this
 *  augments only the instructions the model receives; the authored prompt + its digest are unchanged.
 *  Returns a new spec (never mutates). Shared by the CUA + concurrent shared-world routes. */
export function withInboxMission(
  spec: DesktopParticipantRun,
  inboxUrl: string,
  address?: string,
  receiving = false,
): DesktopParticipantRun {
  // No assigned identity means no participant inbox; never fall back to the shared operator view.
  if (!address?.trim()) return spec;
  // Captured mail is routed to the assigned identity. Supply that identity and inbox
  // access without requiring the participant to wait or complete the email flow.
  const identity = ` Your email address is ${address}. When the app asks for an email address, enter exactly that.`;
  // The inbox's own limits are named as the inbox's, so a participant does not report them as
  // the app's, without telling the participant it is inside a study harness.
  if (receiving)
    return {
      ...spec,
      instructions: `${spec.instructions}\n\nEmail inbox:${identity} This address is new; it does not replace an existing account's email address. When the app says it sent email, open ${inboxUrl} to check your inbox. Delivery may take a little time. Decide whether to wait or continue based on your situation. Report what you observe if mail is missing or unavailable. The inbox may not show remote images or open some links; that comes from the inbox, not from the app.`,
    };
  return {
    ...spec,
    instructions: `${spec.instructions}\n\nEmail inbox:${identity} Your inbox is available at ${recipientInboxUrl(inboxUrl, address)} in the browser. It holds the email sent to that address. Delivery may take a little time. Decide whether to check it, wait or stop based on your situation and what you observe.`,
  };
}
