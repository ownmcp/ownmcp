import type { FeedRead, FeedSnapshot } from "@ownmcp.dev/contracts/feed";

export const limits = { rows: 5_000, bytes: 1_044_480 } as const;

export type Row = { readonly sequence: number; readonly isEvent: boolean; readonly kind: string; readonly id: string; readonly removed: boolean; readonly body: string; readonly released: boolean };

export type Texts = { readonly position: (sequence: number) => string; readonly continuation: (sequence: number, last: { readonly id: string; readonly kind: string }) => string };

export type Log = { readonly generation: number; readonly head: number; readonly rows: ReadonlyArray<Row>; readonly gap: { readonly sequence: number; readonly end: string | null } | undefined; readonly notSearched: ReadonlyArray<string>; readonly texts: Texts };

const encoder = new TextEncoder();

const size = (value: unknown) => encoder.encode(JSON.stringify(value)).length;

const compared = (one: string, other: string) => Buffer.compare(encoder.encode(one), encoder.encode(other));

const byName = (one: Row, other: Row) => compared(one.id, other.id) || compared(one.kind, other.kind);

const latestOf = (rows: ReadonlyArray<Row>) => {
  const latest = new Map<string, Row>();
  for (const row of rows) {
    const key = `${row.kind}\u0000${row.id}`;
    const last = latest.get(key);
    if (last === undefined || last.removed !== row.removed || last.body !== row.body) latest.set(key, row);
  }
  return latest;
};

const contentOf = ({ kind, id, removed, body }: Row) => (removed ? { kind, id, removed } : { kind, id, removed, body });

const markerOf = ({ kind, id, removed }: Row) => ({ kind, id, removed, skipped: "ResultTooLarge" });

type Candidate = { readonly whole: object; readonly marker: object };

const filled = <Result extends object>(candidates: ReadonlyArray<Candidate>, resultOf: (members: ReadonlyArray<object>, count: number) => Result): Result => {
  const members: Array<object> = [];
  let total = 0;
  for (const [index, { whole, marker }] of candidates.entries()) {
    if (members.length === limits.rows) break;
    const empty = size(resultOf([], index + 1));
    const member = empty + size(whole) > limits.bytes ? marker : whole;
    const next = total + size(member) + (index === 0 ? 0 : 1);
    if (index > 0 && empty + next > limits.bytes) break;
    total = next;
    members.push(member);
  }
  const result = resultOf(members, members.length);
  if (size(result) !== size(resultOf([], members.length)) + total) throw new Error("The bytes of the expected page differ from the sum of its parts.");
  return result;
};

const gapOf = ({ texts }: Log, { sequence, end }: { readonly sequence: number; readonly end: string | null }) =>
  end === null ? { after: texts.position(sequence - 1), sourceExtent: "unknown" as const } : { after: texts.position(sequence - 1), resumeAfterGap: texts.position(sequence), sourceExtent: { through: texts.position(sequence) } };

export const expectedRead = (log: Log, after: number): unknown => {
  const { generation, head, notSearched, texts } = log;
  const latest = latestOf(log.rows);
  const gap = log.gap !== undefined && log.gap.sequence > after ? log.gap : undefined;
  const end = gap === undefined ? head : gap.sequence - 1;
  if (gap !== undefined && after === end) return { _tag: "EventRangeUnavailable", reason: "source_gap", gap: gapOf(log, gap) };
  const shown = log.rows.filter((row) => row.released && row.sequence > after && row.sequence <= end && (row.isEvent || latest.get(`${row.kind}\u0000${row.id}`) === row));
  const candidates = shown.map((row): Candidate => {
    const at = { position: texts.position(row.sequence), sequence: row.sequence, logGeneration: generation };
    const tagged = row.isEvent ? { _tag: "event", ...at, projection: "applied" } : { _tag: "updated", ...at };
    return { whole: { ...tagged, ...contentOf(row) }, marker: { ...tagged, ...markerOf(row) } };
  });
  return filled(candidates, (items, count) => {
    const through = (shown[count]?.sequence ?? end + 1) - 1;
    return { items, position: texts.position(through), sequence: through, logGeneration: generation, notSearched, ...(gap !== undefined && count === shown.length ? { gap: gapOf(log, gap) } : {}) };
  });
};

export const heldRows = (log: Log) => [...latestOf(log.rows).values()].filter(({ released }) => released).toSorted(byName);

export const expectedPage = (log: Log, noted: number, last?: { readonly id: string; readonly kind: string }): unknown => {
  const { generation, notSearched, texts } = log;
  const rest = heldRows(log).filter((row) => last === undefined || (compared(row.id, last.id) || compared(row.kind, last.kind)) > 0);
  return filled(
    rest.map((row): Candidate => ({ whole: { sequence: row.sequence, ...contentOf(row) }, marker: { sequence: row.sequence, ...markerOf(row) } })),
    (entities, count) => {
      const end = rest[count - 1];
      return { position: texts.position(noted), sequence: noted, logGeneration: generation, entities, notSearched, continuation: end === undefined || count === rest.length ? null : texts.continuation(noted, end) };
    },
  );
};

const shortOf = (value: unknown) => {
  const text = JSON.stringify(value) ?? "absent";
  return text.length > 60 ? `${text.slice(0, 48)}..(${text.length})` : text;
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null;

export const differences = (actual: unknown, expected: unknown, at = "result"): ReadonlyArray<string> => {
  if (Bun.deepEquals(actual, expected, true)) return [];
  if (!isRecord(actual) || !isRecord(expected) || Array.isArray(actual) !== Array.isArray(expected)) return [`${at} is ${shortOf(actual)} and should be ${shortOf(expected)}`];
  if (Array.isArray(actual) && Array.isArray(expected) && actual.length !== expected.length) return [`${at} has ${actual.length} members and should have ${expected.length}`];
  return [...new Set([...Object.keys(actual), ...Object.keys(expected)])].flatMap((key) => differences(actual[key], expected[key], `${at}.${key}`));
};

export type Page = FeedRead | FeedSnapshot;

export const isTooLarge = (page: Page) => size(page) > limits.bytes;
