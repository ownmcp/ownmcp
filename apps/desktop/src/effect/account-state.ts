import type { AccountState } from "@ownmcp.dev/contracts/grant";
import type { Html } from "effect/ui/html";
import { accountCopy } from "./account-copy.ts";
import type { Lack } from "./integration-state.ts";
import { Badge } from "./ui/badge.ts";
import { cn } from "./ui/utils.ts";

export type AccountChange = "resume" | "pause" | "disconnect";

export type ShownState = AccountState | "removing" | "notDeleted" | "signingIn" | "notConnected";

const states: Readonly<Record<ShownState, { readonly word: string; readonly dot: string; readonly inUse: boolean | null; readonly turn: number }>> = {
  active: { word: "Connected", dot: "bg-success", inUse: true, turn: 0 },
  paused: { word: "Paused", dot: "bg-muted-foreground", inUse: false, turn: 3 },
  checkpoint: { word: "Check needed", dot: "bg-destructive", inUse: true, turn: 1 },
  signedOut: { word: "Signed out", dot: "bg-destructive", inUse: true, turn: 2 },
  disconnected: { word: "Disconnected", dot: "bg-muted-foreground", inUse: null, turn: 4 },
  signingIn: { word: "Signing in", dot: "bg-muted-foreground", inUse: null, turn: 5 },
  notConnected: { word: "Not connected", dot: "bg-muted-foreground", inUse: null, turn: 6 },
  removing: { word: accountCopy.removingState, dot: "bg-muted-foreground", inUse: null, turn: 7 },
  notDeleted: { word: "Not deleted yet", dot: "bg-destructive", inUse: null, turn: 8 },
  deleting: { word: "Deleting", dot: "bg-muted-foreground", inUse: null, turn: 9 },
  unsupported: { word: "Not supported", dot: "bg-muted-foreground", inUse: null, turn: 10 },
};

type Halt = string | null | undefined;

export const runs = (state: ShownState, halt: Halt) => state === "active" && halt == null;

export const wordOf = (state: ShownState, halt?: Halt) => (state === "active" ? (halt ?? states.active.word) : states[state].word);

export const firstOf = <S extends ShownState>(held: ReadonlyArray<S>) => held.toSorted((left, right) => states[left].turn - states[right].turn)[0];

export type NextStep = "resume" | "signIn" | "open" | "connect";

export const nextSteps: Readonly<Record<ShownState, NextStep | null>> = {
  active: null,
  paused: "resume",
  checkpoint: "open",
  signedOut: "signIn",
  disconnected: "connect",
  signingIn: null,
  notConnected: null,
  removing: null,
  notDeleted: null,
  deleting: null,
  unsupported: null,
};

export const inUse = (state: ShownState) => states[state].inUse;

export const removable = (state: ShownState) => inUse(state) !== null;

const aims: Readonly<Record<AccountChange, boolean | null>> = { resume: true, pause: false, disconnect: null };

export const unmet = (change: AccountChange, state: AccountState) => removable(state) && inUse(state) !== aims[change];

const unavailable = { word: "Not available", dot: "bg-muted-foreground" };

const lacks: Readonly<Record<Lack["_tag"], { readonly word: string; readonly dot: string }>> = {
  Loading: { word: "Getting ready", dot: "bg-muted-foreground" },
  Failed: unavailable,
  NeedsUpdate: { word: "Needs update", dot: "bg-muted-foreground" },
  SwitchedOff: { word: "Switched off", dot: "bg-muted-foreground" },
};

const dotted = <Msg>(h: Html.H<Msg>, { word, dot }: { readonly word: string; readonly dot: string }) =>
  Badge(h, { variant: "outline" }).children(h.span.class(cn("size-1.5 rounded-full", dot)).attr("aria-hidden", "true"), word);

export const LackBadge = <Msg>(h: Html.H<Msg>, { _tag }: Lack) => dotted(h, lacks[_tag]);

export const StateBadge = <Msg>(h: Html.H<Msg>, state: ShownState, { available = true, halt }: { readonly available?: boolean; readonly halt?: Halt } = {}) => {
  if (!available && inUse(state) === true) return dotted(h, unavailable);
  return dotted(h, { word: wordOf(state, halt), dot: state !== "active" || runs(state, halt) ? states[state].dot : unavailable.dot });
};
