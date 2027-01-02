import type { ScopeWriter } from "@ownmcp.dev/contracts/attempt";
import type { OwnerRecording } from "@ownmcp.dev/contracts/recording";
import { DateTime, Schema } from "effect";
import { clock } from "$lib/recovery.ts";
import { YourKeyStore } from "$lib/platform.ts";
import { quoted } from "./activity-copy.ts";
import { type Named, nameOf } from "./assistant-programs.ts";
import { dayOf } from "./integration-copy.ts";
import { sizeText } from "./storage.ts";

export const recordingCopy = {
  title: "Recording",
  list: "Recordings",
  all: (count: number) => `Show all ${count}`,
  fewer: "Show fewer",
  delete: "Delete",
  ask: "Delete this recording?",
  deleted: "Deleted",
  deletedText: (bytes: number) => `This recording, ${sizeText(bytes)}. This cannot be undone.`,
  staysText: (others: number, site: string) => {
    const kept = others === 0 ? "All" : `The other ${others === 1 ? "recording" : `${others} recordings`} and all`;
    return `${kept} actions for ${site}.`;
  },
  otherwise: "Otherwise",
  otherwiseText: "OwnMCP deletes text from the pages after 30 days.",
  ended: "Ended",
  gone: "This recording is no longer on this device",
  back: (owner: string) => `Back to ${owner}`,
  unread: { locked: `${YourKeyStore} is locked, so OwnMCP cannot open these recordings. Unlock it, then open this page again.`, unreadable: "OwnMCP cannot open the file with these recordings." },
};

export const Recorded = Schema.Struct({
  id: Schema.String,
  task: Schema.String,
  state: Schema.Literals(["open", "done", "notDone"]),
  began: Schema.Number,
  ended: Schema.NullOr(Schema.Number),
  reason: Schema.NullOr(Schema.String),
  last: Schema.NullOr(Schema.Struct({ at: Schema.Number, text: Schema.String })),
  assistant: Schema.String,
  bytes: Schema.Number,
});

export type Recorded = typeof Recorded.Type;

const causes: Readonly<Record<string, string>> = {
  noStep: "The assistant took no step for 5 minutes.",
  offline: "The internet was gone.",
  stopped: "OwnMCP stopped.",
  recordingOff: "You turned off recording for this assistant.",
  accessLost: "This assistant lost access to the account.",
  accountPaused: "This account was paused.",
  accountDisconnected: "This account was removed.",
};

const inList = (task: string) => `${task.charAt(0).toLowerCase()}${task.slice(1)}`;

const taskText = (tasks: ReadonlyArray<string>) => tasks.map((task, at) => (at === 0 ? task : inList(task))).join(", ");

const steps: Readonly<Record<string, readonly [named: string, unnamed: string]>> = {
  click: ["Pressed", "Pressed a button"],
  press: ["Pressed", "Pressed a key"],
  type: ["Typed in", "Typed in a field"],
  navigate: ["Opened the page", "Opened a page"],
  snapshot: ["Read", "Read the page"],
  wait: ["Waited for", "Waited for the page"],
};

const stepText = ({ action, name }: NonNullable<OwnerRecording["last"]>) => {
  const [named, unnamed] = steps[action] ?? ["Used", "Took a step"];
  return name === undefined ? unnamed : `${named} ${quoted(name)}`;
};

export type Assistants = { readonly profiles: ReadonlyArray<Named>; readonly registrations: ReadonlyArray<{ readonly clientId: string; readonly name?: string | null }> };

const assistantText = (writer: ScopeWriter, { profiles, registrations }: Assistants) => {
  if (writer.entry === "stdio") return nameOf(profiles.find(({ id }) => id === writer.profile) ?? { id: writer.profile });
  const given = writer.entry === "tailscale" ? registrations.find(({ clientId }) => clientId === writer.clientId)?.name : undefined;
  return given == null ? "an assistant" : quoted(given);
};

const reasonOf = (end: OwnerRecording["end"]) => {
  if (end.state === "notDone") return end.reason === undefined ? null : quoted(end.reason);
  return end.state === "interrupted" ? (causes[end.cause] ?? null) : null;
};

export const recordedOf = ({ id, tasks, began, end, last, assistant, bytes }: OwnerRecording, assistants: Assistants): Recorded => ({
  id,
  task: taskText(tasks),
  state: end.state === "interrupted" ? "notDone" : end.state,
  began: DateTime.toEpochMillis(began),
  ended: end.state === "open" ? null : DateTime.toEpochMillis(end.ended),
  reason: reasonOf(end),
  last: last === undefined ? null : { at: DateTime.toEpochMillis(last.at), text: stepText(last) },
  assistant: assistantText(assistant, assistants),
  bytes,
});

const words = { open: "Recording", done: "Done", notDone: "Not finished" } as const;

const sinceText = (at: number, now: number) => (dayOf(at, now) === "today" ? `since ${clock(at)}` : `since ${momentText(at, now)}`);

export const momentText = (at: number, now: number) => `${dayOf(at, now)} at ${clock(at)}`;

export const rowText = ({ state, began }: Recorded, now: number) => ({ word: words[state], rest: state === "open" ? ` ${sinceText(began, now)}` : `, ${momentText(began, now)}` });

const lengthText = (span: number) => (span < 60_000 ? `${Math.max(1, Math.round(span / 1000))} s` : `${Math.round(span / 60_000)} min`);

export const resultText = ({ state, began, ended }: Recorded, now: number) => {
  if (ended === null) return `Recording ${sinceText(began, now)}`;
  return `${words[state]} ${state === "done" ? "in" : "after"} ${lengthText(ended - began)}`;
};

const capital = (word: string) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`;

export const linesOf = ({ assistant, began, last, ended }: Recorded, now: number) => [
  { key: "began", time: clock(began), text: `Started by ${assistant}`, end: capital(dayOf(began, now)) },
  ...(last === null ? [] : [{ key: "last", time: clock(last.at), text: last.text, end: null }]),
  ...(ended === null ? [] : [{ key: "ended", time: clock(ended), text: recordingCopy.ended, end: null }]),
];

export const shownRows = 5;
