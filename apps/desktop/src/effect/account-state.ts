import type { AccountState } from "@ownmcp/contracts/grant";
import type { Html } from "effect/ui/html";
import { accountCopy } from "./account-copy.ts";
import { Badge } from "./ui/badge.ts";
import { cn } from "./ui/utils.ts";

export type AccountChange = "resume" | "pause" | "disconnect";

export type ShownState = AccountState | "removing" | "signingIn" | "notConnected";

const states: Readonly<Record<ShownState, { readonly word: string; readonly dot: string; readonly inUse: boolean | null }>> = {
  active: { word: "Connected", dot: "bg-success", inUse: true },
  paused: { word: "Paused", dot: "bg-muted-foreground", inUse: false },
  checkpoint: { word: "Check needed", dot: "bg-destructive", inUse: true },
  signedOut: { word: "Signed out", dot: "bg-destructive", inUse: true },
  disconnected: { word: "Disconnected", dot: "bg-muted-foreground", inUse: null },
  signingIn: { word: "Signing in", dot: "bg-muted-foreground", inUse: null },
  notConnected: { word: "Not connected", dot: "bg-muted-foreground", inUse: null },
  removing: { word: accountCopy.removingState, dot: "bg-muted-foreground", inUse: null },
  deleting: { word: "Deleting", dot: "bg-muted-foreground", inUse: null },
  unsupported: { word: "Not supported", dot: "bg-muted-foreground", inUse: null },
};

export type NextStep = "resume" | "signIn" | "open" | "connect";

export const nextSteps: Readonly<Record<AccountState, NextStep | null>> = {
  active: null,
  paused: "resume",
  checkpoint: "open",
  signedOut: "signIn",
  disconnected: "connect",
  deleting: null,
  unsupported: null,
};

export const inUse = (state: ShownState) => states[state].inUse;

export const removable = (state: ShownState) => inUse(state) !== null;

const aims: Readonly<Record<AccountChange, boolean | null>> = { resume: true, pause: false, disconnect: null };

export const unmet = (change: AccountChange, state: AccountState) => removable(state) && inUse(state) !== aims[change];

export const StateBadge = <Msg>(h: Html.H<Msg>, state: ShownState) =>
  Badge(h, { variant: "outline" }).children(h.span.class(cn("size-1.5 rounded-full", states[state].dot)).attr("aria-hidden", "true"), states[state].word);
