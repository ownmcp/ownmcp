import { type Credential, type CustodianUnavailable, establish, memoryCustodian, redact } from "@ownmcp.dev/core/redact";
import { Effect, type Schema } from "effect";
import type { ObservedBody } from "./body.ts";
import type { Learnt } from "./compared.ts";
import { markerOf, type Marks } from "./marks.ts";
import { makeRoom } from "./room.ts";

const limits = { characters: 1024 * 1024, values: 20_000 } as const;

export interface StoredEntry {
  readonly kind: string;
  readonly detail: unknown;
  readonly sent?: ObservedBody;
  readonly received?: ObservedBody;
}

export type Masking = (entry: StoredEntry) => Effect.Effect<StoredEntry, CustodianUnavailable>;

export interface Taught {
  readonly add: (learnt: Learnt) => void;
  readonly learnt: () => Learnt | undefined;
  readonly late: () => ReadonlyArray<Credential>;
  readonly settles: (late: ReadonlyArray<Credential>) => void;
}

export const makeTaught = (size: number = limits.characters): Taught => {
  const [known, named, open, room] = [new Map<string, Credential>(), new Set<string>(), new Map<string, Credential>(), makeRoom(size)];
  let isWhole = true;
  return {
    add: ({ credentials, isNamed }) => {
      for (const found of credentials) {
        const { value, identified } = found;
        if (isNamed(value)) named.add(value);
        const before = known.get(value);
        if (before?.identified === true || before?.identified === identified) continue;
        if (before === undefined && (known.size >= limits.values || !room.take(value.length))) {
          isWhole = false;
          continue;
        }
        known.set(value, found);
        open.set(value, found);
      }
    },
    learnt: () => (isWhole ? { credentials: [...known.values()], isNamed: (value) => named.has(value) } : undefined),
    late: () => [...open.values()],
    settles: (late) => {
      for (const { value } of late) open.delete(value);
    },
  };
};

const own = "taught";

export const maskingOf = (credentials: ReadonlyArray<Credential>, marks: Marks): Effect.Effect<Masking> =>
  Effect.gen(function* () {
    const comparison = yield* establish([own], [memoryCustodian(own, credentials)]);
    if (comparison._tag === "Unavailable") return yield* Effect.die(new Error("A comparison with its own custodian is always established."));
    const values = new Set(credentials.map(({ value }) => value));
    const marker = markerOf(marks, (value) => values.has(value));
    const bodyOf = (body: ObservedBody): Effect.Effect<ObservedBody, CustodianUnavailable> => ("text" in body ? Effect.map(redact(body.text, comparison, [], marker), (text) => ({ ...body, text })) : Effect.succeed(body));
    return ({ kind, detail, sent, received }) =>
      Effect.gen(function* () {
        return {
          kind,
          detail: yield* redact(detail as Schema.Json, comparison, [], marker),
          ...(sent === undefined ? {} : { sent: yield* bodyOf(sent) }),
          ...(received === undefined ? {} : { received: yield* bodyOf(received) }),
        };
      });
  });
