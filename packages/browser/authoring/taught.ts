import { atOnce, inSteps, type Steps } from "@ownmcp.dev/core/paced";
import { type Comparison, type Credential, type Custodian, type CustodianUnavailable, type Established, establish, holdsKnown, makeMemory, redact, type RedactedText, withoutBeginning } from "@ownmcp.dev/core/redact";
import { Effect, type Schema } from "effect";
import { bodyLimits, type ObservedBody } from "./body.ts";
import { isHeld, type Learnt } from "./compared.ts";
import { type Entered, makeEntered } from "./entered.ts";
import { markerOf, type Marks } from "./marks.ts";
import { cutMark } from "./outline.ts";
import { makeRoom } from "./room.ts";
import { makeCarrying } from "./typed.ts";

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
  readonly known: () => Learnt;
  readonly learnt: () => Learnt | undefined;
  readonly late: () => ReadonlyArray<Credential>;
  readonly settles: (late: ReadonlyArray<Credential>) => void;
  readonly types: (text: string) => void;
  readonly typed: () => ReadonlyArray<string>;
  readonly comparison: (required: ReadonlyArray<string>, custodians: Effect.Effect<ReadonlyArray<Custodian>>) => Effect.Effect<Comparison>;
  readonly rows: (texts: ReadonlyArray<string>) => ReadonlyMap<number, string>;
  readonly clear: () => void;
}

const own = "taught";

const reading = function* (waiting: Array<Credential>, learns: (found: Credential) => void): Steps<void> {
  for (let next = waiting.pop(); next !== undefined; next = waiting.pop()) {
    learns(next);
    yield;
  }
};

export const makeTaught = (size: number = bodyLimits.compared): Taught => {
  const [known, named, open, room] = [new Map<string, Credential>(), new Set<string>(), new Map<string, Credential>(), makeRoom(size)];
  const typed: Array<string> = [];
  const entered = makeEntered();
  const waiting: Array<Credential> = [];
  let [memory, rows] = [makeMemory(own), makeCarrying()];
  let [isWhole, isRead, isOpen] = [true, true, true];
  const add = ({ credentials, isNamed }: Learnt) => {
    for (const found of isOpen ? credentials : []) {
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
      waiting.push(found);
    }
  };
  const hears = () => add({ credentials: entered.credentials(), isNamed: () => true });
  const all = (): Learnt => ({ credentials: [...known.values()], isNamed: (value) => named.has(value) });
  const learns = function* (): Steps<void> {
    hears();
    yield* reading(waiting, (found) => {
      memory.learns(found);
      rows.whole(found.value);
    });
  };
  return {
    entered,
    comparison: (required, custodians) => Effect.andThen(inSteps(learns), Effect.flatMap(custodians, (others) => establish([own, ...required], [memory, ...others]))),
    rows: (texts) => atOnce(rows.find(texts)),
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
    known: () => {
      hears();
      return all();
    },
    learnt: () => {
      hears();
      return isWhole && isRead && entered.isWhole() ? all() : undefined;
    },
    late: () => {
      hears();
      return [...open.values()];
    },
    settles: (late) => {
      for (const { value } of late) open.delete(value);
    },
    clear: () => {
      [isWhole, isOpen] = [false, false];
      entered.clear();
      for (const held of [known, named, open]) held.clear();
      [waiting.length, typed.length] = [0, 0];
      room.clear();
      [memory, rows] = [makeMemory(own), makeCarrying()];
    },
  };
};

const comparing = (credentials: ReadonlyArray<Credential>): Effect.Effect<Established> =>
  Effect.gen(function* () {
    const memory = makeMemory(own);
    yield* inSteps(() => reading([...credentials], memory.learns));
    const comparison = yield* establish([own], [memory]);
    return comparison._tag === "Unavailable" ? yield* Effect.die(new Error("A comparison with its own custodian is always established.")) : comparison;
  });

export const maskingOf = (credentials: ReadonlyArray<Credential>, marks: Marks): Effect.Effect<Masking> =>
  Effect.gen(function* () {
    const [comparison, anywhere] = [yield* comparing(credentials), yield* comparing(credentials.map(({ value, identified }) => ({ value, identified })))];
    const values = new Set(credentials.map(({ value }) => value));
    const wholeOf = yield* inSteps(() => withoutBeginning([...values]));
    const marker = markerOf(marks, (value) => values.has(value));
    const bodyOf = (body: ObservedBody): Effect.Effect<ObservedBody, CustodianUnavailable> =>
      Effect.gen(function* () {
        if (!("text" in body) || body.text === "") return body;
        const whole = (yield* holdsKnown(body.text, anywhere)) ? { ...body, text: yield* redact(body.text, comparison, [], marker) } : body;
        const end = body.state === "outline" && body.text.endsWith(cutMark) ? cutMark : "";
        if (!("text" in whole) || (body.state !== "cut" && end === "")) return whole;
        const written = whole.text.slice(0, whole.text.length - end.length) as RedactedText;
        const text = yield* inSteps(() => wholeOf(written));
        return text === written ? whole : { ...whole, text: `${text}${end}` as RedactedText };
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
