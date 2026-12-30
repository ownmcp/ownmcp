import { createHash } from "node:crypto";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { Range } from "@ownmcp.dev/icu";
import { Clock, Effect, Schema } from "effect";
import type { SqlError } from "effect/sql";
import type { Generation, SearchUnavailable } from "./generation.ts";
import type { Attribution, Candidate, Mirror } from "./mirror.ts";
import { Unicode, type UnicodeService } from "./unicode.ts";

export const limits = {
  queryScalars: 256,
  rows: 200,
  bytes: 1_048_576,
  timeMs: 250,
  snippetBytes: 4_096,
  responseBytes: 262_144,
} as const;

const batchRows = 64;

export type AccountSearch = {
  readonly account: string;
  readonly scopes: ReadonlyArray<string>;
  readonly mirror: Mirror;
} & ({ readonly kinds: ReadonlyArray<string>; readonly notSearched?: ReadonlyArray<string> } | { readonly kinds?: never; readonly notSearched?: never });

export interface Interval {
  readonly start: number;
  readonly end: number;
  readonly verifiedSince?: number;
}

export interface SearchRequest {
  readonly query: string;
  readonly accounts: ReadonlyArray<AccountSearch>;
  readonly rows?: number;
  readonly bytes?: number;
  readonly timeMs?: number;
  readonly snippetBytes?: number;
  readonly responseBytes?: number;
  readonly cursor?: string;
  readonly interval?: Interval;
}

export interface Snippet {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

export interface Hit {
  readonly account: string;
  readonly kind: string;
  readonly id: string;
  readonly match: Range;
  readonly snippet: Snippet;
  readonly source: "mirror";
  readonly readAt: number;
  readonly attribution: Attribution;
}

export interface Skipped {
  readonly account: string;
  readonly kind: string;
  readonly id: string;
  readonly reason: "ResultTooLarge";
}

export type Progress = { readonly account: string; readonly notSearched?: ReadonlyArray<string> } & ({ readonly state: "complete" | "partial" | "unchecked" } | { readonly state: "unavailable"; readonly reason: SearchUnavailable["reason"] });

export interface SearchPage {
  readonly hits: ReadonlyArray<Hit>;
  readonly skipped: ReadonlyArray<Skipped>;
  readonly progress: ReadonlyArray<Progress>;
  readonly cursor: string | null;
  readonly exhausted: boolean;
  readonly negative: boolean;
}

type InputInvalid = Extract<CatalogError, { readonly _tag: "InputInvalid" }>;
type ResultTooLarge = Extract<CatalogError, { readonly _tag: "ResultTooLarge" }>;
type CursorExpired = Extract<CatalogError, { readonly _tag: "CursorExpired" }>;

export type SearchError = InputInvalid | ResultTooLarge | CursorExpired | SqlError.SqlError;

const invalid = (path: string, text: string): InputInvalid => ({ _tag: "InputInvalid", details: [{ origin: "caller", text }], paths: [path] });
const tooLarge: ResultTooLarge = { _tag: "ResultTooLarge" };
const expired: CursorExpired = { _tag: "CursorExpired" };

const utf8 = (text: string) => Buffer.byteLength(text, "utf8");

export const validQuery = (query: string): InputInvalid | undefined => {
  if (!query.isWellFormed()) return invalid("/query", "The query holds an unpaired surrogate.");
  if (query.includes("\0")) return invalid("/query", "The query holds U+0000.");
  const scalars = [...query].length;
  if (scalars === 0 || scalars > limits.queryScalars) return invalid("/query", `The query has ${scalars} scalars, and the limit is 1 to ${limits.queryScalars}.`);
  return undefined;
};

const positionOf = (sorted: ReadonlyArray<number>, value: number) => {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((sorted[middle] ?? 0) < value) low = middle + 1;
    else high = middle;
  }
  return sorted[low] === value ? low : -1;
};

export const snippetOf = (unicode: UnicodeService, body: string, [start, end]: Range, allowance: number, boundaries: ReadonlyArray<number> = Array.from(unicode.graphemes(body))): Snippet | undefined => {
  let used = utf8(body.slice(start, end));
  if (used > allowance) return undefined;
  let left = positionOf(boundaries, start);
  let right = positionOf(boundaries, end);
  const cost = (from: number | undefined, to: number | undefined) => (from === undefined || to === undefined ? Number.POSITIVE_INFINITY : utf8(body.slice(from, to)));
  for (let leftTurn = true; ; leftTurn = !leftTurn) {
    const leftCost = left > 0 ? cost(boundaries[left - 1], boundaries[left]) : Number.POSITIVE_INFINITY;
    const rightCost = right !== -1 && right < boundaries.length - 1 ? cost(boundaries[right], boundaries[right + 1]) : Number.POSITIVE_INFINITY;
    const leftFits = left !== -1 && used + leftCost <= allowance;
    const rightFits = used + rightCost <= allowance;
    if (!leftFits && !rightFits) break;
    if ((leftTurn && leftFits) || !rightFits) {
      used += leftCost;
      left -= 1;
    } else {
      used += rightCost;
      right += 1;
    }
  }
  const from = boundaries[left] ?? start;
  const to = boundaries[right] ?? end;
  return { start: from, end: to, text: body.slice(from, to) };
};

const Position = Schema.Struct({
  account: Schema.String,
  scopes: Schema.String,
  kinds: Schema.optionalKey(Schema.String),
  notSearched: Schema.optionalKey(Schema.String),
  slot: Schema.NullOr(Schema.String),
  data: Schema.NullOr(Schema.String),
  after: Schema.Number,
  done: Schema.Boolean,
  proof: Schema.NullOr(Schema.Array(Schema.Int)),
});
const Cursor = Schema.Struct({ query: Schema.String, interval: Schema.NullOr(Schema.Struct({ start: Schema.Number, end: Schema.Number, verifiedSince: Schema.optionalKey(Schema.Number) })), found: Schema.Boolean, uncertain: Schema.Boolean, positions: Schema.Array(Position) });
type Position = typeof Position.Type;
type Cursor = typeof Cursor.Type;
const cursorJson = Schema.fromJsonString(Cursor);
const encodeCursor = (cursor: Cursor) => Buffer.from(Schema.encodeSync(cursorJson)(cursor)).toString("base64url");
const decodeCursor = (text: string) => Schema.decodeUnknownOption(cursorJson)(Buffer.from(text, "base64url").toString("utf8"));

const continued = (recorded: ReadonlyArray<Position>, asked: ReadonlyArray<Position>) => {
  const kept: Position[] = [];
  for (const position of recorded) {
    const next = asked[kept.length];
    if (position.account === next?.account && position.scopes === next.scopes && position.kinds === next.kinds && position.notSearched === next.notSearched) kept.push(position);
  }
  return kept.length === asked.length ? kept : undefined;
};

type Entry = {
  readonly index: number;
  readonly target: AccountSearch;
  readonly candidate: Candidate;
  readonly hits: ReadonlyArray<Hit>;
  readonly skip: Skipped | undefined;
  readonly response: number;
  readonly missing: boolean;
};

type Searched = Exclude<Progress["state"], "unavailable">;

type Cut = { readonly position: Position; after: number; state: Searched; proof: ReadonlyArray<number> | null };

type Build = {
  readonly hits: Hit[];
  readonly skipped: Skipped[];
  readonly entries: Entry[];
  readonly blockers: Entry[];
  readonly cuts: ReadonlyArray<Cut | undefined>;
  fatal: Entry | undefined;
  uncertain: boolean;
  responseLeft: number;
  terminalOnly: boolean;
};

const proofOf = ({ mirror, kinds }: AccountSearch, scopes: ReadonlyArray<string>, { start, end, verifiedSince }: Interval) =>
  mirror.atomically(
    Effect.gen(function* () {
      const covered = yield* Effect.forEach(scopes, (scope) => mirror.covers(scope, start, end, { verifiedSince, kinds }));
      const versions = yield* mirror.versions(scopes);
      return scopes.length > 0 && covered.every(Boolean) ? versions : null;
    }),
  );

const intervalOf = (interval: Interval | undefined): Interval | null =>
  interval === undefined ? null : { start: interval.start, end: interval.end, ...(interval.verifiedSince === undefined ? {} : { verifiedSince: interval.verifiedSince }) };

const digestOf = (text: string) => createHash("sha256").update(text).digest("base64url");
const listDigestOf = (list: ReadonlyArray<string>) => digestOf(JSON.stringify(list.toSorted()));

const positive = (path: string, value: number | undefined, fallback: number) =>
  value === undefined ? Effect.succeed(fallback) : Number.isSafeInteger(value) && value > 0 ? Effect.succeed(value) : Effect.fail(invalid(path, `${path.slice(1)} must be a positive integer.`));

const finite = (interval: Interval | null) =>
  Effect.forEach(Object.entries(interval ?? {}), ([field, value]) => (Number.isFinite(value) ? Effect.void : Effect.fail(invalid(`/interval/${field}`, `${field} must be a finite number.`))), { discard: true });

const smallestHit = utf8(JSON.stringify({ account: "", kind: "", id: "", match: [0, 0], snippet: { start: 0, end: 0, text: "" }, source: "mirror", readAt: 0, attribution: { author: null } })) + 1;

type Availability = { readonly generation: Generation } | { readonly reason: SearchUnavailable["reason"] };

const availabilityOf = ({ mirror }: AccountSearch) =>
  mirror.active.pipe(
    Effect.map((generation): Availability => ({ generation })),
    Effect.catchTag("SearchUnavailable", ({ reason }) => Effect.succeed<Availability>({ reason })),
  );

const progressOf = (target: AccountSearch, availability: Availability | undefined, state: Searched): Progress => {
  const named = { account: target.account, ...(target.notSearched === undefined ? {} : { notSearched: target.notSearched }) };
  return availability !== undefined && "reason" in availability ? { ...named, state: "unavailable", reason: availability.reason } : { ...named, state };
};

const reserved = (accounts: ReadonlyArray<AccountSearch>, availability: ReadonlyArray<Availability>, positions: ReadonlyArray<Position>, query: string, interval: Interval | null, terminal: boolean) =>
  utf8(
    JSON.stringify({
      hits: [],
      skipped: [],
      progress: accounts.map((target, index) => progressOf(target, availability[index], terminal ? "complete" : "unchecked")),
      cursor: terminal
        ? null
        : encodeCursor({
            query,
            interval,
            found: false,
            uncertain: false,
            positions: positions.map((position, index) => ({
              ...position,
              after: Number.MAX_SAFE_INTEGER,
              done: false,
              proof: interval === null ? null : (accounts[index]?.scopes ?? []).map(() => Number.MAX_SAFE_INTEGER),
            })),
          }),
      exhausted: terminal,
      negative: false,
    }),
  );

export const search = (request: SearchRequest): Effect.Effect<SearchPage, SearchError, Unicode> =>
  Effect.gen(function* () {
    const unicode = yield* Unicode;
    const wrong = validQuery(request.query);
    if (wrong !== undefined) return yield* Effect.fail(wrong);
    const rows = yield* positive("/rows", request.rows, limits.rows);
    const bytes = yield* positive("/bytes", request.bytes, limits.bytes);
    const timeMs = yield* positive("/timeMs", request.timeMs, limits.timeMs);
    const snippetBytes = yield* positive("/snippetBytes", request.snippetBytes, limits.snippetBytes);
    const responseBytes = yield* positive("/responseBytes", request.responseBytes, limits.responseBytes);
    const needle = unicode.nfc(request.query).text;
    const digest = digestOf(needle);
    const interval = intervalOf(request.interval);
    yield* finite(interval);
    const sortedScopes = request.accounts.map(({ scopes }) => scopes.toSorted());

    const availability = yield* Effect.forEach(request.accounts, availabilityOf);
    const generations = availability.map((one) => ("generation" in one ? one.generation : undefined));
    const fresh: ReadonlyArray<Position> = request.accounts.map(({ account, scopes, kinds, notSearched }, index) => ({
      account,
      scopes: listDigestOf(scopes),
      ...(kinds === undefined ? {} : { kinds: listDigestOf(kinds) }),
      ...(notSearched === undefined ? {} : { notSearched: listDigestOf(notSearched) }),
      slot: generations[index]?.slot ?? null,
      data: generations[index]?.dataSha256 ?? null,
      after: 0,
      done: false,
      proof: null,
    }));
    let resumed = { found: false, uncertain: false, positions: fresh };
    if (request.cursor !== undefined) {
      const decoded = decodeCursor(request.cursor);
      if (decoded._tag === "None") return yield* Effect.fail(invalid("/cursor", "The cursor is malformed."));
      const cursor = decoded.value;
      const sameRequest =
        cursor.query === digest &&
        cursor.interval?.start === interval?.start &&
        cursor.interval?.end === interval?.end &&
        cursor.interval?.verifiedSince === interval?.verifiedSince;
      const kept = continued(cursor.positions, fresh);
      if (!sameRequest || kept === undefined) return yield* Effect.fail(invalid("/cursor", "The cursor belongs to another query, account list, scope list, list of kinds or interval."));
      const answering = kept.map((position, index) => ({ position, generation: generations[index] }));
      if (answering.some(({ position, generation }) => generation !== undefined && position.slot !== null && (position.slot !== generation.slot || position.data !== generation.dataSha256))) return yield* Effect.fail(expired);
      const interrupted = answering.some(({ position, generation }) => generation === undefined && (position.done || position.after > 0));
      resumed = {
        found: cursor.found,
        uncertain: cursor.uncertain || kept.length < cursor.positions.length || interrupted,
        positions: answering.map(({ position, generation }) => (generation === undefined || position.slot !== null ? position : { ...position, slot: generation.slot, data: generation.dataSha256 })),
      };
    }

    const { positions } = resumed;

    const page = yield* Effect.gen(function* () {
      const started = yield* Clock.currentTimeMillis;
      const cursorRoom = reserved(request.accounts, availability, positions, digest, interval, false) - reserved(request.accounts, availability, positions, digest, interval, true);
      const removed = new Set<string>();
      const proofs = new Map<number, { readonly proof: ReadonlyArray<number> | null }>();
      const keyOf = (index: number, candidate: Candidate) => JSON.stringify([index, candidate.entry, candidate.stamp]);

      const built = (disturbed: boolean) =>
        Effect.gen(function* () {
          const build: Build = {
            hits: [],
            skipped: [],
            entries: [],
            blockers: [],
            fatal: undefined,
            uncertain: resumed.uncertain || disturbed,
            responseLeft: responseBytes - reserved(request.accounts, availability, positions, digest, interval, true),
            terminalOnly: false,
            cuts: request.accounts.map((_, index) => {
              const position = positions[index];
              return position === undefined ? undefined : { position, after: position.after, state: position.done ? "complete" : "unchecked", proof: position.proof };
            }),
          };
          let rowsLeft = rows;
          let bytesLeft = bytes;
          let read = 0;
          let passed = 0;
          const spentAt = (now: number) => read + passed > 0 && (rowsLeft === 0 || now - started >= timeMs);
          const admitted = (size: number) => {
            if (size <= build.responseLeft - (build.terminalOnly ? 0 : cursorRoom) || (read === 0 && size <= build.responseLeft)) {
              build.terminalOnly = build.terminalOnly || size > build.responseLeft - cursorRoom;
              build.responseLeft -= size;
              return true;
            }
            return false;
          };

          for (const [index, target] of request.accounts.entries()) {
            const cut = build.cuts[index];
            const generation = generations[index];
            if (cut === undefined || generation === undefined || cut.state === "complete") continue;
            if (build.fatal !== undefined || spentAt(yield* Clock.currentTimeMillis)) continue;
            if (cut.after === 0 && interval !== null && (target.notSearched ?? []).length === 0) {
              const known = proofs.get(index);
              const proof = known === undefined ? yield* proofOf(target, sortedScopes[index] ?? [], interval) : known.proof;
              proofs.set(index, { proof });
              cut.proof = proof;
            }
            const inspected = (candidate: Candidate, found: Pick<Entry, "hits" | "skip" | "response" | "missing">) => build.entries.push({ index, target, candidate, ...found });
            const blocked = (candidate: Candidate, fatal: boolean) => {
              const entry: Entry = { index, target, candidate, hits: [], skip: undefined, response: 0, missing: false };
              build.blockers.push(entry);
              if (fatal) build.fatal = entry;
            };
            let after = cut.after;
            let state: Searched = "partial";
            while (state === "partial") {
              const limit = Math.min(rowsLeft, batchRows);
              const batch = yield* target.mirror.candidates(generation, { needle, scopes: target.scopes, ...(target.kinds === undefined ? {} : { kinds: target.kinds }), after, limit });
              if (batch.withheld > 0) build.uncertain = true;
              let stopped = false;
              for (const candidate of batch.rows) {
                if (removed.has(keyOf(index, candidate))) {
                  after = candidate.entry;
                  passed += 1;
                  build.uncertain = true;
                  continue;
                }
                const now = yield* Clock.currentTimeMillis;
                if (spentAt(now) || (candidate.bytes <= bytes && candidate.bytes > bytesLeft)) {
                  blocked(candidate, false);
                  stopped = true;
                  break;
                }
                if (candidate.expiresAt !== null && candidate.expiresAt <= now) {
                  inspected(candidate, { hits: [], skip: undefined, response: 0, missing: false });
                  rowsLeft -= 1;
                  read += 1;
                  after = candidate.entry;
                  continue;
                }
                if (candidate.bytes > bytes) {
                  const skip: Skipped = { account: target.account, kind: candidate.kind, id: candidate.id, reason: "ResultTooLarge" };
                  const size = utf8(JSON.stringify(skip)) + 1;
                  if (!admitted(size)) {
                    blocked(candidate, read === 0);
                    stopped = true;
                    break;
                  }
                  build.skipped.push(skip);
                  inspected(candidate, { hits: [], skip, response: size, missing: false });
                  build.uncertain = true;
                } else {
                  const body = yield* target.mirror.body(candidate, target.scopes);
                  if (body === undefined) {
                    build.uncertain = true;
                    inspected(candidate, { hits: [], skip: undefined, response: 0, missing: true });
                  } else {
                    const ranges = unicode.literalRanges(body, needle, Math.floor(Math.max(0, build.responseLeft) / smallestHit) + 1);
                    const boundaries = ranges.length === 0 ? [] : Array.from(unicode.graphemes(body));
                    const rowHits: Hit[] = [];
                    let rowBytes = 0;
                    let unfit = false;
                    for (const match of ranges) {
                      const snippet = snippetOf(unicode, body, match, snippetBytes, boundaries);
                      if (snippet === undefined) {
                        unfit = true;
                        break;
                      }
                      const hit: Hit = { account: target.account, kind: candidate.kind, id: candidate.id, match, snippet, source: "mirror", readAt: candidate.readAt, attribution: candidate.attribution };
                      rowBytes += utf8(JSON.stringify(hit)) + 1;
                      if (rowBytes > build.responseLeft) break;
                      rowHits.push(hit);
                    }
                    bytesLeft -= candidate.bytes;
                    if (unfit || rowBytes > build.responseLeft || !admitted(rowBytes)) {
                      blocked(candidate, unfit || read === 0);
                      stopped = true;
                      break;
                    }
                    build.hits.push(...rowHits);
                    inspected(candidate, { hits: rowHits, skip: undefined, response: rowBytes, missing: false });
                  }
                }
                rowsLeft -= 1;
                read += 1;
                after = candidate.entry;
              }
              if (stopped) break;
              after = Math.max(after, batch.after);
              passed += batch.withheld;
              if (batch.done) state = "complete";
              else if (spentAt(yield* Clock.currentTimeMillis)) break;
            }
            cut.after = after;
            cut.state = state;
          }
          return build;
        });

      const finalRead = (build: Build) =>
        Effect.gen(function* () {
          const entries = [...build.entries, ...build.blockers];
          const failed = new Set(entries.filter((entry) => entry.missing));
          const fenced = entries.flatMap((entry) => {
            const { fence } = entry.target.mirror;
            return failed.has(entry) || fence === undefined || entry.candidate.retentionClass !== "cache" ? [] : [{ entry, fence }];
          });
          for (const check of new Set(fenced.map(({ fence }) => fence.check))) {
            const asked = fenced.filter(({ fence }) => fence.check === check);
            const rowsOf = asked.flatMap(({ entry, fence }) => (entry.candidate.fenceEpoch === null ? [] : [{ account: fence.account, kind: entry.candidate.kind, id: entry.candidate.id, fenceEpoch: entry.candidate.fenceEpoch }]));
            const verdicts = rowsOf.length === asked.length ? yield* check(rowsOf) : [];
            for (const [at, { entry }] of asked.entries()) if (verdicts[at] !== "eligible") failed.add(entry);
          }
          for (const index of new Set(entries.map((entry) => entry.index))) {
            const own = entries.filter((entry) => entry.index === index && !failed.has(entry));
            const first = own[0];
            if (first === undefined) continue;
            const live = yield* first.target.mirror.present(own.map((entry) => entry.candidate));
            for (const [at, entry] of own.entries()) if (live[at] !== true) failed.add(entry);
          }
          return [...failed];
        });

      const dropped = (build: Build, failed: ReadonlyArray<Entry>) => {
        for (const entry of failed) {
          build.uncertain = true;
          if (entry === build.fatal) build.fatal = undefined;
          const cut = build.cuts[entry.index];
          if (cut !== undefined) cut.after = Math.max(cut.after, entry.candidate.entry);
          const at = build.entries.indexOf(entry);
          if (at < 0) continue;
          build.entries.splice(at, 1);
          for (const hit of entry.hits) build.hits.splice(build.hits.indexOf(hit), 1);
          if (entry.skip !== undefined) build.skipped.splice(build.skipped.indexOf(entry.skip), 1);
          build.responseLeft += entry.response;
        }
        build.terminalOnly = build.responseLeft < cursorRoom;
      };

      let build = yield* built(false);
      for (let failed = yield* finalRead(build); failed.length > 0; failed = yield* finalRead(build)) {
        if ((yield* Clock.currentTimeMillis) - started >= timeMs) {
          dropped(build, failed);
          break;
        }
        for (const entry of failed) removed.add(keyOf(entry.index, entry.candidate));
        build = yield* built(true);
      }
      if (build.fatal !== undefined) return yield* Effect.fail(tooLarge);
      const { hits, skipped, uncertain, terminalOnly } = build;
      const progress: Progress[] = [];
      const next: Position[] = [];
      for (const [index, target] of request.accounts.entries()) {
        const cut = build.cuts[index];
        if (cut === undefined) continue;
        progress.push(progressOf(target, availability[index], cut.state));
        next.push({ ...cut.position, after: cut.after, done: cut.state === "complete", proof: cut.proof });
      }
      const found = resumed.found || hits.length > 0;
      const exhausted = progress.every(({ state }) => state === "complete" || state === "unavailable");
      if (terminalOnly && !exhausted) return yield* Effect.fail(tooLarge);
      const covered =
        interval !== null &&
        interval.start < interval.end &&
        request.accounts.length > 0 &&
        (yield* Effect.forEach(request.accounts, (target, index) => {
          const recorded = next[index]?.proof ?? null;
          if (recorded === null) return Effect.succeed(false);
          return Effect.map(proofOf(target, sortedScopes[index] ?? [], interval), (current) => current !== null && current.length === recorded.length && current.every((version, at) => version === recorded[at]));
        })).every(Boolean);
      return {
        hits,
        skipped,
        progress,
        cursor: exhausted ? null : encodeCursor({ query: digest, interval, found, uncertain, positions: next }),
        exhausted,
        negative: progress.every(({ state }) => state === "complete") && !found && !uncertain && covered,
      } satisfies SearchPage;
    });

    if (utf8(JSON.stringify(page)) > responseBytes) return yield* Effect.fail(tooLarge);
    return page;
  });
