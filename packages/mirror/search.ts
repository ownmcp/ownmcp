import { createHash } from "node:crypto";
import type { CatalogError } from "@ownmcp/contracts/errors";
import type { Range } from "@ownmcp/icu";
import { Clock, Effect, Schema } from "effect";
import type { SqlError } from "effect/sql";
import type { SearchUnavailable } from "./generation.ts";
import type { Attribution, Mirror } from "./mirror.ts";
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

export interface AccountSearch {
  readonly account: string;
  readonly scopes: ReadonlyArray<string>;
  readonly mirror: Mirror;
}

export interface Interval {
  readonly start: number;
  readonly end: number;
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

export interface Progress {
  readonly account: string;
  readonly state: "complete" | "partial" | "unchecked";
}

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

export type SearchError = InputInvalid | ResultTooLarge | CursorExpired | SearchUnavailable | SqlError.SqlError;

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

const Position = Schema.Struct({ account: Schema.String, scopes: Schema.String, slot: Schema.String, data: Schema.String, after: Schema.Number, done: Schema.Boolean });
const Cursor = Schema.Struct({ query: Schema.String, found: Schema.Boolean, uncertain: Schema.Boolean, positions: Schema.Array(Position) });
type Position = typeof Position.Type;
type Cursor = typeof Cursor.Type;
const cursorJson = Schema.fromJsonString(Cursor);
const encodeCursor = (cursor: Cursor) => Buffer.from(Schema.encodeSync(cursorJson)(cursor)).toString("base64url");
const decodeCursor = (text: string) => Schema.decodeUnknownOption(cursorJson)(Buffer.from(text, "base64url").toString("utf8"));

const digestOf = (text: string) => createHash("sha256").update(text).digest("base64url");

const positive = (path: string, value: number | undefined, fallback: number) =>
  value === undefined ? Effect.succeed(fallback) : Number.isSafeInteger(value) && value > 0 ? Effect.succeed(value) : Effect.fail(invalid(path, `${path.slice(1)} must be a positive integer.`));

const smallestHit = utf8(JSON.stringify({ account: "", kind: "", id: "", match: [0, 0], snippet: { start: 0, end: 0, text: "" }, source: "mirror", readAt: 0, attribution: { author: null } })) + 1;

const reserved = (accounts: ReadonlyArray<AccountSearch>, positions: ReadonlyArray<Position>, query: string, terminal: boolean) =>
  utf8(
    JSON.stringify({
      hits: [],
      skipped: [],
      progress: accounts.map(({ account }) => ({ account, state: terminal ? "complete" : "unchecked" })),
      cursor: terminal ? null : encodeCursor({ query, found: false, uncertain: false, positions: positions.map((position) => ({ ...position, after: Number.MAX_SAFE_INTEGER, done: false })) }),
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

    const generations = yield* Effect.forEach(request.accounts, ({ mirror }) => mirror.active);
    const fresh: ReadonlyArray<Position> = request.accounts.map(({ account, scopes }, index) => ({
      account,
      scopes: digestOf(JSON.stringify(scopes.toSorted())),
      slot: generations[index]?.slot ?? "a",
      data: generations[index]?.dataSha256 ?? "",
      after: 0,
      done: false,
    }));
    let resumed = { found: false, uncertain: false, positions: fresh };
    if (request.cursor !== undefined) {
      const decoded = decodeCursor(request.cursor);
      if (decoded._tag === "None") return yield* Effect.fail(invalid("/cursor", "The cursor is malformed."));
      const cursor = decoded.value;
      const sameRequest =
        cursor.query === digest &&
        cursor.positions.length === fresh.length &&
        cursor.positions.every((position, index) => position.account === fresh[index]?.account && position.scopes === fresh[index]?.scopes);
      if (!sameRequest) return yield* Effect.fail(invalid("/cursor", "The cursor belongs to another query, account list or scope list."));
      if (cursor.positions.some((position, index) => position.slot !== fresh[index]?.slot || position.data !== fresh[index]?.data)) return yield* Effect.fail(expired);
      resumed = { found: cursor.found, uncertain: cursor.uncertain, positions: cursor.positions };
    }

    const { positions } = resumed;

    const page = yield* Effect.gen(function* () {
      let { found, uncertain } = resumed;
      const started = yield* Clock.currentTimeMillis;
      const hits: Hit[] = [];
      const skipped: Skipped[] = [];
      const progress: Progress[] = [];
      const next: Position[] = [];
      let rowsLeft = rows;
      let bytesLeft = bytes;
      let responseLeft = responseBytes - reserved(request.accounts, positions, digest, true);
      const cursorRoom = reserved(request.accounts, positions, digest, false) - reserved(request.accounts, positions, digest, true);
      let terminalOnly = false;
      let read = 0;
      const spentAt = (now: number) => read > 0 && (rowsLeft === 0 || now - started >= timeMs);
      const admitted = (size: number) => {
        if (size <= responseLeft - (terminalOnly ? 0 : cursorRoom) || (read === 0 && size <= responseLeft)) {
          terminalOnly = terminalOnly || size > responseLeft - cursorRoom;
          responseLeft -= size;
          return true;
        }
        return false;
      };

      for (const [index, target] of request.accounts.entries()) {
        const position = positions[index];
        const generation = generations[index];
        if (position === undefined || generation === undefined) continue;
        if (position.done) {
          progress.push({ account: target.account, state: "complete" });
          next.push(position);
          continue;
        }
        let after = position.after;
        let state: Progress["state"] = spentAt(yield* Clock.currentTimeMillis) ? "unchecked" : "partial";
        while (state === "partial") {
          const limit = Math.min(rowsLeft, batchRows);
          const batch = yield* target.mirror.candidates(generation, { needle, scopes: target.scopes, after, limit });
          let stopped = false;
          for (const candidate of batch) {
            const now = yield* Clock.currentTimeMillis;
            if (spentAt(now) || (candidate.bytes <= bytes && candidate.bytes > bytesLeft)) {
              stopped = true;
              break;
            }
            if (candidate.expiresAt !== null && candidate.expiresAt <= now) {
              rowsLeft -= 1;
              read += 1;
              after = candidate.entry;
              continue;
            }
            if (candidate.bytes > bytes) {
              const skip: Skipped = { account: target.account, kind: candidate.kind, id: candidate.id, reason: "ResultTooLarge" };
              if (!admitted(utf8(JSON.stringify(skip)) + 1)) {
                if (read === 0) return yield* Effect.fail(tooLarge);
                stopped = true;
                break;
              }
              skipped.push(skip);
              uncertain = true;
            } else {
              const body = yield* target.mirror.body(candidate, target.scopes);
              if (body === undefined) uncertain = true;
              else {
                const ranges = unicode.literalRanges(body, needle, Math.floor(Math.max(0, responseLeft) / smallestHit) + 1);
                const boundaries = ranges.length === 0 ? [] : Array.from(unicode.graphemes(body));
                const rowHits: Hit[] = [];
                let rowBytes = 0;
                for (const match of ranges) {
                  const snippet = snippetOf(unicode, body, match, snippetBytes, boundaries);
                  if (snippet === undefined) return yield* Effect.fail(tooLarge);
                  const hit: Hit = { account: target.account, kind: candidate.kind, id: candidate.id, match, snippet, source: "mirror", readAt: candidate.readAt, attribution: candidate.attribution };
                  rowBytes += utf8(JSON.stringify(hit)) + 1;
                  if (rowBytes > responseLeft) break;
                  rowHits.push(hit);
                }
                bytesLeft -= candidate.bytes;
                if (rowBytes > responseLeft || !admitted(rowBytes)) {
                  if (read === 0) return yield* Effect.fail(tooLarge);
                  stopped = true;
                  break;
                }
                hits.push(...rowHits);
              }
            }
            rowsLeft -= 1;
            read += 1;
            after = candidate.entry;
          }
          if (stopped) break;
          if (batch.length < limit) state = "complete";
          else if (spentAt(yield* Clock.currentTimeMillis)) break;
        }
        progress.push({ account: target.account, state });
        next.push({ ...position, after, done: state === "complete" });
      }

      found = found || hits.length > 0;
      const exhausted = progress.every(({ state }) => state === "complete");
      if (terminalOnly && !exhausted) return yield* Effect.fail(tooLarge);
      const interval = request.interval;
      const covered =
        interval !== undefined &&
        request.accounts.every(({ scopes }) => scopes.length > 0) &&
        (yield* Effect.forEach(request.accounts, ({ mirror, scopes }) => Effect.forEach(scopes, (scope) => mirror.covers(scope, interval.start, interval.end)))).flat().every(Boolean);
      return {
        hits,
        skipped,
        progress,
        cursor: exhausted ? null : encodeCursor({ query: digest, found, uncertain, positions: next }),
        exhausted,
        negative: exhausted && !found && !uncertain && covered,
      } satisfies SearchPage;
    });

    if (utf8(JSON.stringify(page)) > responseBytes) return yield* Effect.fail(tooLarge);
    return page;
  });
