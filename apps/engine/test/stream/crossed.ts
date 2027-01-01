import type { FeedRead, FeedSnapshot } from "@ownmcp.dev/contracts/feed";
import { Effect, Result } from "effect";
import { mirrorAt } from "../../../../packages/mirror/test/mirror-support.ts";
import { readerAt } from "../../../../packages/mirror/test/changelog-support.ts";
import { readPage, snapshotPage } from "../../src/events/feed.ts";
import { makePositions, type Reader } from "../../src/events/position.ts";
import { type Case, type ClientName, generation, kinds, type Write } from "./cases.ts";
import { differences, expectedPage, expectedRead, heldRows, isTooLarge, limits, type Log, type Page, type Row } from "./oracle.ts";
import { feedClient } from "./feed-client.ts";

const reader: Reader = { surface: "mcp", principal: { entry: "stdio", profile: "default" }, integration: "site", account: "a" };

const [released, other] = ["released", "other"];

const mostPages = 40;

const wide = limits.bytes - 1_000;

const memoized = <Value>(make: (key: string) => Value) => {
  const known = new Map<string, Value>();
  return (key: string) => {
    const found = known.get(key) ?? make(key);
    known.set(key, found);
    return found;
  };
};

const rightsOf = memoized((named) => {
  const open = kinds.filter((kind) => named.includes(kind));
  const accepted = open.map((entity) => ({ digest: released, entity }));
  const positions = makePositions(new Uint8Array(32), reader, { installation: "one", grant: 1, kinds: open, accepted });
  const positionAt = memoized((place) => {
    const [at = 0, sequence = 0] = place.split(" ").map(Number);
    return positions.position({ generation: at, sequence });
  });
  return { accepted, positions, positionAt };
});

type Following = { readonly client: ReturnType<typeof feedClient>; readonly noted: number; readonly noticed: string; next: string | null; last: { readonly id: string; readonly kind: string } | undefined };

export const crossedAt = (file: string) =>
  Effect.gen(function* () {
    const { mirror, sql } = yield* mirrorAt(file, "fresh");
    const read = yield* readerAt(file);

    return ({ steps, open, matches }: Case) =>
      Effect.gen(function* () {
        for (const table of ["entity", "change_occurrence", "change_gap", "change_checkpoint"]) yield* sql.unsafe(`DELETE FROM ${table}`);
        yield* sql`UPDATE change_log SET generation = ${generation}, sequence = 0`;
        const { accepted, positions, positionAt } = rightsOf(open.join(" "));
        const rows: Array<Row> = [];
        const wrong: Array<string> = [];
        const following = new Map<ClientName, Following>();
        let current: number = generation;
        let head = 0;
        let occurrences = 0;
        let gap: Log["gap"];

        const log = (): Log => ({
          generation: current,
          head: head,
          rows,
          gap,
          notSearched: [],
          texts: { position: (sequence) => positionAt(`${current} ${sequence}`), continuation: (sequence, last) => positions.continuation({ generation: current, sequence }, last) },
        });
        const cut = () => ({ read, log: { generation: current, sequence: head, retained: 0 }, positions, checked: { open, closed: [], accepted, reader, installation: "one", grant: 1 } });
        const checked = (name: string, page: Page | undefined, actual: unknown, expected: unknown) => {
          wrong.push(...differences(actual, expected, name));
          if (page !== undefined && isTooLarge(page)) wrong.push(`${name} is above the limit of bytes`);
        };

        const rowOf = ({ id, kind, body, removed, isEvent }: Write): Row => ({ sequence: (head = head + 1), isEvent, kind, id, removed, body, released: open.includes(kind) && (removed || matches(id)) });

        const write = (step: Write) =>
          Effect.gen(function* () {
            const { id, kind, body, removed, isEvent } = step;
            const named = { kind, id, scope: kind, arrivedAt: 0, ...(isEvent ? { occurrence: `o${(occurrences = occurrences + 1)}` } : {}) };
            yield* mirror.commit({ source: "stream", changes: [removed ? { ...named, removed } : { ...named, removed, body, text: id, attribution: { author: null }, digest: matches(id) ? released : other }] });
            rows.push(rowOf(step));
          });

        const repeated = (step: Write, count: number) =>
          Effect.gen(function* () {
            yield* write(step);
            yield* sql`INSERT INTO change_occurrence (seq, source, occurrence, arrived_at, kind, id, removed, body, digest, projection)
              WITH RECURSIVE counted (number) AS (SELECT 1 UNION ALL SELECT number + 1 FROM counted WHERE number < ${count - 1})
              SELECT ${head} + number, 'stream', 'repeated-' || (${head} + number), 0, ${step.kind}, ${step.id}, 0, ${step.body}, ${matches(step.id) ? released : other}, 'applied' FROM counted`;
            yield* sql`UPDATE change_log SET sequence = sequence + ${count - 1}`;
            for (let done = 1; done < count; done += 1) rows.push(rowOf(step));
          });

        const missed = (named: ReadonlyArray<string>, end: string | null) =>
          Effect.gen(function* () {
            yield* mirror.commit({ source: "stream", changes: [], gaps: [{ scope: null, epoch: "e1", start: `s${head}`, end, noticedAt: 0, kinds: named }] });
            head = head + 1;
            if (named.some((kind) => open.includes(kind))) gap = { sequence: head, end };
          });

        const paged = (name: ClientName, continuation: string | undefined) =>
          Effect.gen(function* () {
            const known = following.get(name) ?? { client: feedClient(), noted: head, noticed: "", next: null, last: undefined };
            const answer = yield* Effect.result(snapshotPage(continuation)(cut()));
            const expected = expectedPage(log(), known.noted, known.last);
            if (Result.isFailure(answer)) return void wrong.push(`the snapshot of ${name} was refused`);
            const page: FeedSnapshot = answer.success;
            checked(`the snapshot of ${name}`, page, page, expected);
            known.client.snapshot(page);
            following.set(name, { ...known, noticed: page.position, next: page.continuation, last: page.entities.at(-1) });
          });

        const rest = (name: ClientName) =>
          Effect.gen(function* () {
            for (let pages = 0; pages < mostPages; pages += 1) {
              const next = following.get(name)?.next ?? null;
              if (next === null) return;
              yield* paged(name, next);
            }
            wrong.push(`the snapshot of ${name} did not end`);
          });

        const followed = (name: ClientName, { client, noted, noticed }: Following) =>
          Effect.gen(function* () {
            let [after, text] = [noted, noticed];
            for (let pages = 0; pages < mostPages; pages += 1) {
              const answer = yield* Effect.result(readPage(text)(cut()));
              const at = `the read of ${name} after ${after}`;
              if (Result.isFailure(answer)) {
                const refusal = "error" in answer.failure ? answer.failure.error : answer.failure;
                checked(at, undefined, refusal, current === generation ? expectedRead(log(), after) : { _tag: "EventRangeUnavailable", reason: "log_retired", logGeneration: current });
                if (current !== generation || gap === undefined || gap.end === null) return;
                [after, text] = [gap.sequence, positions.position({ generation: current, sequence: gap.sequence })];
                continue;
              }
              if (current !== generation) return void wrong.push(`${at} was answered from a retired log`);
              const { page }: { readonly page: FeedRead } = answer.success;
              checked(at, page, page, expectedRead(log(), after));
              client.read(page);
              if (wrong.length > 0) return;
              if (page.gap === undefined && page.sequence === head) return;
              [after, text] = [page.sequence, page.position];
            }
            wrong.push(`the reads of ${name} did not end`);
          });

        const compared = (name: ClientName, { client }: Following) => {
          const contents: Readonly<Record<string, unknown>> = client.contents();
          const held = heldRows(log());
          if (client.backwards() > 0) wrong.push(`${name} saw a number twice or backwards`);
          if (Object.keys(contents).length !== held.length) wrong.push(`${name} holds ${Object.keys(contents).length} entities of ${held.length}`);
          for (const { kind, id, removed, body } of held) {
            const content = contents[JSON.stringify([kind, id])];
            const isLeftOut = typeof content === "object" && content !== null && JSON.stringify(body).length > wide;
            if (!isLeftOut && content !== (removed ? null : body)) wrong.push(`${name} holds another ${kind} ${id}`);
          }
        };

        for (const step of steps) {
          switch (step.step) {
            case "write":
              yield* write(step);
              break;
            case "run":
              yield* repeated(step.write, step.count);
              break;
            case "touch":
              yield* missed(["hidden"], "later");
              break;
            case "gap":
              yield* missed(kinds, rows.length % 2 === 0 ? null : "later");
              break;
            case "retire":
              yield* sql`UPDATE change_log SET generation = generation + 1`;
              current = generation + 1;
              break;
            case "first page":
              yield* paged(step.client, undefined);
              break;
            case "other pages":
              yield* rest(step.client);
              break;
          }
        }
        for (const [name, held] of following) {
          yield* followed(name, held);
          if (current === generation && (gap === undefined || gap.end !== null) && wrong.length === 0) compared(name, held);
        }
        return wrong;
      });
  });
