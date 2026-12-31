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
  readonly parent?: string | undefined;
  readonly target?: string | undefined;
}

export interface Proofs {
  readonly joins: (session: string, birth: Birth) => void;
  readonly forget: (session: string) => void;
  readonly see: (event: Event) => void;
  readonly fails: (session: string) => void;
  readonly hasDocument: (session: string) => boolean;
  readonly isOfPageBefore: (target: string | undefined) => boolean;
  readonly answers: (session: string, document: Document | undefined) => void;
  readonly awaits: () => boolean;
  readonly begin: () => void;
  readonly ends: (session: string, document: Document | undefined) => void;
  readonly missing: () => number;
}

interface Proof {
  readonly target: string | undefined;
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
const Prerendered = Schema.decodeUnknownOption(Schema.Struct({ pipelineId: Schema.String, status: Schema.Literals(["Pending", "Running", "Ready", "Success"]) }));

const isStillThere = ({ frame, known, last }: Proof) => frame === undefined || (known === undefined ? last?.url === "" : last?.loader === known);

export const makeProofs = (page: string): Proofs => {
  const proofs = new Map<string, Proof>();
  const prerendered = new Set<string>();
  const targetsBefore = new Set<string | undefined>();
  let hasBegun = false;

  const leaves = (session: string, isEnd: boolean) => {
    const proof = proofs.get(session);
    if (proof === undefined) return;
    if (proof.isOfPageBefore && proof.hasStarted) proofs.delete(session);
    else if (isEnd && proof.frame === undefined && proof.wasPaused && proof.hasStarted) proof.hasEnded = true;
    else proof.hasLeft = true;
  };

  const followed = () => {
    for (const [session, proof] of proofs) {
      if (session === page || proof.isApart) continue;
      if (proof.target !== undefined) targetsBefore.add(proof.target);
      if (proof.hasLeft && proof.hasStarted) proofs.delete(session);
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
    joins: (session, { frame, document, wasPaused = false, goesOn = wasPaused, isApart = false, parent, target }) => {
      proofs.set(session, { target, frame, wasPaused, isApart: isApart || proofs.get(parent ?? "")?.isApart === true, known: document, last: undefined, goesOn, hasStarted: document !== undefined, hasEnded: false, hasLeft: false, isOfPageBefore: false });
    },
    forget: (session) => void proofs.delete(session),
    see: (event) => {
      if (event.method === "Target.detachedFromTarget") leaves(Option.getOrUndefined(Detached(event.params))?.sessionId ?? "", true);
      if (event.method === "Page.frameNavigated") navigated(event);
      if (event.method === "Preload.prerenderStatusUpdated" && proofs.has(event.sessionId ?? "")) Option.map(Prerendered(event.params), ({ pipelineId }) => prerendered.add(pipelineId));
      if (event.method === "Inspector.targetCrashed" || event.method === "Inspector.detached") leaves(event.sessionId ?? "", false);
    },
    fails: (session) => {
      const proof = proofs.get(session);
      if (proof !== undefined) Object.assign(proof, { hasStarted: false, hasLeft: true });
    },
    hasDocument: (session) => proofs.get(session)?.frame !== undefined,
    isOfPageBefore: (target) => targetsBefore.has(target),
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
    missing: () => [...proofs.values()].filter((proof) => !proof.hasStarted || !proof.hasEnded || proof.hasLeft || !isStillThere(proof)).length + prerendered.size,
  };
};
