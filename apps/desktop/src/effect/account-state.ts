import type { AccountState } from "@ownmcp/contracts/grant";
import type { Html } from "effect/ui/html";
import { Badge } from "./ui/badge.ts";
import { cn } from "./ui/utils.ts";

const states: Readonly<Record<AccountState, { readonly word: string; readonly dot: string }>> = {
  active: { word: "Connected", dot: "bg-success" },
  paused: { word: "Paused", dot: "bg-muted-foreground" },
  checkpoint: { word: "Check needed", dot: "bg-destructive" },
  signedOut: { word: "Signed out", dot: "bg-destructive" },
  disconnected: { word: "Disconnected", dot: "bg-muted-foreground" },
  deleting: { word: "Deleting", dot: "bg-muted-foreground" },
  unsupported: { word: "Not supported", dot: "bg-muted-foreground" },
};

export const StateBadge = <Msg>(h: Html.H<Msg>, state: AccountState) =>
  Badge(h, { variant: "outline" }).children(h.span.class(cn("size-1.5 rounded-full", states[state].dot)).attr("aria-hidden", "true"), states[state].word);
