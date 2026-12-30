import type { AlsoThere, Disconnected, ObservedKind, Step, UncertainReason } from "@ownmcp.dev/actions/clients";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { type Disconnection, othersIn } from "./assistant-disconnect-run.ts";

export type Screen = { readonly running: boolean; readonly late: boolean; readonly failure: { readonly error: CatalogError; readonly others: ReadonlyArray<string> } | null } & (
  | { readonly kind: "ask" }
  | { readonly kind: "others"; readonly others: ReadonlyArray<string> }
  | { readonly kind: "ended"; readonly result: Disconnected }
);

export const screenOf = (disconnection: Disconnection | null): Screen => {
  const still = { running: false, late: false, failure: null };
  if (disconnection === null) return { ...still, kind: "ask" };
  if (disconnection.step === "answered") return { ...still, kind: "ended", result: disconnection.result };
  const { before, confirmed } = disconnection;
  const running = disconnection.step === "disconnecting";
  const others = running ? confirmed : othersIn(disconnection.error);
  const now = running ? { running, late: disconnection.late, failure: null } : { ...still, failure: { error: disconnection.error, others: confirmed ?? [] } };
  if (others !== null && others !== undefined) return { ...now, failure: null, kind: "others", others };
  return before === null ? { ...now, kind: "ask" } : { ...now, kind: "ended", result: before };
};

type Entry = "there" | "maybe" | "other" | "changed" | "unreadable" | "failed";

export type Left = { readonly entry: Entry | null; readonly beside: UncertainReason | null; readonly also: ReadonlyArray<AlsoThere>; readonly step: { readonly step: Step; readonly destination: string } | null; readonly again: boolean };

const seenAs = { absent: "maybe", own_fingerprint: "there", foreign_entry: "other", unreadable: "unreadable" } as const satisfies { readonly [kind in ObservedKind]: Entry };

const unsure: ReadonlySet<Entry> = new Set<Entry>(["changed", "other", "unreadable"]);

export const mayHaveAccess = (left: Left | null) => left !== null && (left.beside !== null || (left.entry !== null && unsure.has(left.entry)));

export const leftIn = (result: Disconnected): Left | null => {
  switch (result.state) {
    case "removed":
    case "already_absent":
      return null;
    case "client_managed": {
      const { alsoLeft: beside = null, alsoThere: also = [], destination, reason, step } = result;
      if (reason === "extension") return { entry: null, beside, also: [{ destination, reason, step }, ...also], step: null, again: false };
      return { entry: "there", beside, also, step: { step, destination }, again: false };
    }
    case "unresolved":
      return { entry: seenAs[result.observed], beside: result.alsoLeft ?? null, also: result.alsoThere ?? [], step: null, again: true };
    case "entry_left":
      return { entry: result.reason, beside: null, also: [], step: null, again: result.reason === "failed" };
  }
};
