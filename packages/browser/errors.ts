import type { ToolResultError } from "@ownmcp.dev/contracts/errors";
import { Schema } from "effect";

export class ChromeRefused extends Schema.TaggedError<ChromeRefused>()("ChromeRefused", {
  reason: Schema.Literals(["absent", "version", "channel"]),
  found: Schema.String,
}) {}

export class FrameTooLarge extends Schema.TaggedError<FrameTooLarge>()("FrameTooLarge", { budget: Schema.Number }) {}

export class AnswerTooLarge extends Schema.TaggedError<AnswerTooLarge>()("AnswerTooLarge", { budget: Schema.Number }) {}

export class PipeEnded extends Schema.TaggedError<PipeEnded>()("PipeEnded", { detail: Schema.String }) {}

export class NoAnswer extends Schema.TaggedError<NoAnswer>()("NoAnswer", { method: Schema.String }) {}

export class Refused extends Schema.TaggedError<Refused>()("Refused", { method: Schema.String, detail: Schema.String }) {}

export class SetupFailed extends Schema.TaggedError<SetupFailed>()("SetupFailed", { setup: Schema.String, detail: Schema.String, profile: Schema.optionalKey(Schema.String) }) {}

export class ProfileHeld extends Schema.TaggedError<ProfileHeld>()("ProfileHeld", {
  profile: Schema.String,
  reason: Schema.Literals(["foreign", "unverifiable", "lingering"]),
}) {}

export class QueueOverflow extends Schema.TaggedError<QueueOverflow>()("QueueOverflow", { limit: Schema.Number }) {}

export type BrowserFailure = ChromeRefused | FrameTooLarge | AnswerTooLarge | PipeEnded | NoAnswer | Refused | SetupFailed | ProfileHeld | QueueOverflow;

const unavailable: ToolResultError = { _tag: "SessionUnavailable" };

const catalogClasses: { readonly [T in BrowserFailure["_tag"]]: ToolResultError } = {
  ChromeRefused: unavailable,
  FrameTooLarge: unavailable,
  AnswerTooLarge: unavailable,
  PipeEnded: unavailable,
  NoAnswer: unavailable,
  Refused: unavailable,
  SetupFailed: unavailable,
  ProfileHeld: unavailable,
  QueueOverflow: unavailable,
};

export const catalogErrorOf = (failure: BrowserFailure): ToolResultError => catalogClasses[failure._tag];
