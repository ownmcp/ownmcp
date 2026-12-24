import type { AccountList, AccountState } from "@ownmcp/contracts/grant";
import type { Html } from "effect/ui/html";
import { Badge } from "./ui/badge.ts";
import { cn } from "./ui/utils.ts";

const states: Readonly<Record<AccountState, { readonly word: string; readonly dot: string; readonly inUse: boolean | null }>> = {
  active: { word: "Connected", dot: "bg-success", inUse: true },
  paused: { word: "Paused", dot: "bg-muted-foreground", inUse: false },
  signedOut: { word: "Signed out", dot: "bg-destructive", inUse: true },
  disconnected: { word: "Disconnected", dot: "bg-muted-foreground", inUse: null },
  deleting: { word: "Deleting", dot: "bg-muted-foreground", inUse: null },
  unsupported: { word: "Not supported", dot: "bg-muted-foreground", inUse: null },
};

const missing = { word: "Not in this version", dot: "bg-muted-foreground" };

export const inUse = (state: AccountState) => states[state].inUse;

export const StateBadge = <Msg>(h: Html.H<Msg>, { state, integrationInstalled }: Pick<AccountList["accounts"][number], "state" | "integrationInstalled">) => {
  const { word, dot } = integrationInstalled || inUse(state) === null ? states[state] : missing;
  return Badge(h, { variant: "outline" }).children(h.span.class(cn("size-1.5 rounded-full", dot)).attr("aria-hidden", "true"), word);
};
