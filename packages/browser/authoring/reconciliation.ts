import type { CaptureCause, CaptureDisposition, CaptureHoldings } from "@ownmcp.dev/contracts/authoring";
import type { Journal, SessionOwner } from "@ownmcp.dev/core/journal";
import { Effect, Result } from "effect";
import type { Receipt } from "./recorder.ts";
import { type Ending, endingOf } from "./runner.ts";

export interface StoredCapture extends Partial<Pick<CaptureHoldings, "hops" | "sockets">> {
  readonly ended: boolean;
  readonly closed?: Receipt["closed"];
}

export interface StoredCaptures {
  readonly isOpen: (capture: string) => boolean;
  readonly settled: (owner: SessionOwner, capture: string, ending: Ending) => Effect.Effect<StoredCapture | undefined, { readonly cause: CaptureCause }>;
}

export interface Reconciled extends Omit<StoredCapture, "ended" | "closed"> {
  readonly id: string;
  readonly disposition: CaptureDisposition;
}

export const reconcile = (journal: Pick<Journal, "pendingCaptures" | "captureEnded">, captures: StoredCaptures) =>
  Effect.gen(function* () {
    const reconciled: Array<Reconciled> = [];
    for (const { owner, receipt } of yield* journal.pendingCaptures) {
      const { id } = receipt.capture;
      if (captures.isOpen(id)) continue;
      const ending = endingOf(receipt);
      const found = yield* Effect.result(captures.settled(owner, id, ending));
      if (Result.isFailure(found)) {
        reconciled.push({ id, disposition: "pending" });
        continue;
      }
      const { ended = false, closed, ...counts } = found.success ?? {};
      const isWhole = closed === undefined ? ending.dispatch === "not-started" : closed !== "lost";
      const disposition = ended && isWhole ? "complete" : "lost";
      yield* journal.captureEnded(owner, receipt.id, disposition);
      reconciled.push({ id, disposition, ...counts });
    }
    return reconciled;
  });
