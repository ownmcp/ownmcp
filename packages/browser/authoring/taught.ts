import { type Credential, type CustodianUnavailable, establish, holdsKnown, memoryCustodian, redact, withoutEnd } from "@ownmcp.dev/core/redact";
import { Effect, type Schema } from "effect";
import { bodyLimits, type ObservedBody } from "./body.ts";
import { isHeld, type Learnt } from "./compared.ts";
import { type Entered, makeEntered } from "./entered.ts";
import { markerOf, type Marks } from "./marks.ts";
import { makeRoom } from "./room.ts";

const mostValues = 20_000;

export interface StoredEntry {
  readonly kind: string;
  readonly detail: unknown;
  readonly sent?: ObservedBody;
  readonly received?: ObservedBody;
}

export type Masking = (entry: StoredEntry) => Effect.Effect<StoredEntry, CustodianUnavailable>;

export interface Taught {
  readonly entered: Entered;
  readonly add: (learnt: Learnt) => void;
  readonly reads: (isRead: boolean) => void;
  readonly misses: () => void;
  readonly isLost: () => boolean;
  readonly learnt: (forNames?: boolean) => Learnt | undefined;
  readonly late: () => ReadonlyArray<Credential>;
  readonly settles: (late: ReadonlyArray<Credential>) => void;
  readonly types: (text: string) => void;
  readonly typed: () => ReadonlyArray<string>;
}

export const makeTaught = (size: number = bodyLimits.compared): Taught => {
  const [known, named, open, room] = [new Map<string, Credential>(), new Set<string>(), new Map<string, Credential>(), makeRoom(size)];
  const typed: Array<string> = [];
  const entered = makeEntered();
  let [isWhole, isRead] = [true, true];
  const add = ({ credentials, isNamed }: Learnt) => {
    for (const found of credentials) {
      const { value } = found;
      if (isNamed(value)) named.add(value);
      const before = known.get(value);
      if (isHeld(before, found)) continue;
      if (before === undefined && (known.size >= mostValues || !room.take(value.length))) {
        isWhole = false;
        continue;
      }
      known.set(value, found);
      open.set(value, found);
    }
  };
  const hears = () => add({ credentials: entered.credentials(), isNamed: () => false });
  return {
    entered,
    types: (text) => void typed.push(text),
    typed: () => [...typed],
    add,
    reads: (found) => {
      isRead = found;
    },
    misses: () => {
      isWhole = false;
    },
    isLost: () => !isWhole || entered.isLost(),
    learnt: (forNames = false) => {
      hears();
      return isWhole && (forNames || (isRead && entered.isWhole())) ? { credentials: [...known.values()], isNamed: (value) => named.has(value) } : undefined;
    },
    late: () => {
      hears();
      return [...open.values()];
    },
    settles: (late) => {
      for (const { value } of late) open.delete(value);
    },
  };
};

const own = "taught";

const widestSpelling = 12;

export const maskingOf = (credentials: ReadonlyArray<Credential>, marks: Marks): Effect.Effect<Masking> =>
  Effect.gen(function* () {
    const comparison = yield* establish([own], [memoryCustodian(own, credentials)]);
    if (comparison._tag === "Unavailable") return yield* Effect.die(new Error("A comparison with its own custodian is always established."));
    const anywhere = yield* establish([own], [memoryCustodian(own, credentials.map(({ value, identified }) => ({ value, identified })))]);
    if (anywhere._tag === "Unavailable") return yield* Effect.die(new Error("A comparison with its own custodian is always established."));
    const values = new Set(credentials.map(({ value }) => value));
    const divided = widestSpelling * credentials.reduce((longest, { value }) => Math.max(longest, value.length), 0);
    const marker = markerOf(marks, (value) => values.has(value));
    const bodyOf = (body: ObservedBody): Effect.Effect<ObservedBody, CustodianUnavailable> =>
      Effect.gen(function* () {
        if (!("text" in body) || body.text === "") return body;
        const whole = (yield* holdsKnown(body.text, anywhere)) ? { ...body, text: yield* redact(body.text, comparison, [], marker) } : body;
        return body.state === "cut" ? { ...whole, text: withoutEnd(whole.text, divided) } : whole;
      });
    return (entry) =>
      Effect.gen(function* () {
        const { kind, detail, sent, received } = entry;
        const holds = yield* holdsKnown(JSON.stringify(detail), anywhere);
        const [asked, answered] = [sent === undefined ? undefined : yield* bodyOf(sent), received === undefined ? undefined : yield* bodyOf(received)];
        if (!holds && asked === sent && answered === received) return entry;
        return {
          kind,
          detail: holds ? yield* redact(detail as Schema.Json, comparison, [], marker) : detail,
          ...(asked === undefined ? {} : { sent: asked }),
          ...(answered === undefined ? {} : { received: answered }),
        };
      });
  });
