import { Option, Schema } from "effect";
import type { Event } from "../supervisor.ts";

export interface Document {
  readonly loader: string;
  readonly url: string;
}

export interface Birth {
  readonly frame?: string | undefined;
  readonly document?: string;
  readonly wasPaused?: boolean;
  readonly goesOn?: boolean;
  readonly isApart?: boolean;
}

export interface Proofs {
  readonly joins: (session: string, birth: Birth) => void;
  readonly forget: (session: string) => void;
  readonly see: (event: Event) => void;
  readonly leaves: (session: string) => void;
  readonly hasDocument: (session: string) => boolean;
  readonly answers: (session: string, document: Document | undefined) => void;
  readonly awaits: () => boolean;
  readonly begin: () => void;
  readonly ends: (session: string, document: Document | undefined) => void;
  readonly missing: () => number;
}

interface Proof {
  readonly frame: string | undefined;
  readonly wasPaused: boolean;
  readonly isApart: boolean;
  known: string | undefined;
  last: Document | undefined;
  goesOn: boolean;
  hasStarted: boolean;
  hasEnded: boolean;
  hasLeft: boolean;
  isOfPageBefore: boolean;
}

const Detached = Schema.decodeUnknownOption(Schema.Struct({ sessionId: Schema.String }));
const Navigated = Schema.decodeUnknownOption(Schema.Struct({ frame: Schema.Struct({ id: Schema.String, loaderId: Schema.String }) }));

const isStillThere = ({ frame, known, last }: Proof) => frame === undefined || (known === undefined ? last?.url === "" : last?.loader === known);

export const makeProofs = (page: string): Proofs => {
  const proofs = new Map<string, Proof>();
  let hasBegun = false;

  const leaves = (session: string) => {
    const proof = proofs.get(session);
    if (proof?.isOfPageBefore === true) proofs.delete(session);
    else if (proof !== undefined) proof.hasLeft = true;
  };

  const followed = () => {
    for (const [session, proof] of proofs) {
      if (session === page || proof.isApart) continue;
      if (proof.frame !== undefined || proof.hasLeft) proofs.delete(session);
      else proof.isOfPageBefore = true;
    }
  };

  const navigated = (event: Event) => {
    const next = Option.getOrUndefined(Navigated(event.params))?.frame;
    const proof = proofs.get(event.sessionId ?? "");
    if (next === undefined || proof === undefined || next.id !== proof.frame || next.loaderId === proof.known) return;
    if (!proof.goesOn) proof.hasLeft = true;
    else {
      proof.known = next.loaderId;
      proof.goesOn = false;
      if (event.sessionId === page) followed();
    }
  };

  return {
    joins: (session, { frame, document, wasPaused = false, goesOn = wasPaused, isApart = false }) => {
      proofs.set(session, { frame, wasPaused, isApart, known: document, last: undefined, goesOn, hasStarted: document !== undefined, hasEnded: false, hasLeft: false, isOfPageBefore: false });
    },
    forget: (session) => void proofs.delete(session),
    see: (event) => {
      if (event.method === "Target.detachedFromTarget") leaves(Option.getOrUndefined(Detached(event.params))?.sessionId ?? "");
      if (event.method === "Page.frameNavigated") navigated(event);
      if (event.method === "Inspector.targetCrashed" || event.method === "Inspector.detached") leaves(event.sessionId ?? "");
    },
    leaves,
    hasDocument: (session) => proofs.get(session)?.frame !== undefined,
    answers: (session, document) => {
      const proof = proofs.get(session);
      if (proof === undefined || (hasBegun && !proof.wasPaused)) return;
      if (!proof.wasPaused) proof.known = document?.loader;
      proof.hasStarted = true;
    },
    awaits: () => [...proofs.values()].some(({ hasStarted, hasLeft }) => !hasStarted && !hasLeft),
    begin: () => {
      hasBegun = true;
    },
    ends: (session, document) => {
      const proof = proofs.get(session);
      if (proof === undefined) return;
      proof.hasEnded = true;
      proof.last = document;
    },
    missing: () => [...proofs.values()].filter((proof) => !proof.hasStarted || !proof.hasEnded || proof.hasLeft || !isStillThere(proof)).length,
  };
};
