import { landsOn, PageRead } from "@ownmcp.dev/format/page";
import type { Loaded } from "@ownmcp.dev/format/visits";
import { Effect, Option, Schema } from "effect";
import type { Journal } from "./journal.ts";
import { fenceOf, filled, type MirrorAnswers, scopeFenceOf } from "./mirror-answers.ts";

export interface StoredPageRule {
  readonly page: string;
  readonly entity: string;
  readonly key: string;
  readonly address: string;
  readonly digest: string;
  readonly maxAgeMs: number;
}

export type StoredPage = Pick<Loaded, "read" | "readAt">;

export interface PageMark {
  readonly own: number;
  readonly entity: number;
}

const Body = Schema.Struct({ page: PageRead, changes: Schema.Number });
const decode = Schema.decodeUnknownOption(Body);
const encode = Schema.encodeSync(Schema.toCodecJson(Body));

const rowKey = ({ page, key }: StoredPageRule) => `${page}:${key.normalize("NFC").toLowerCase()}`;

const landedAt = ({ address }: StoredPageRule, { landing }: PageRead) => {
  const reached = URL.parse(landing, address);
  return reached !== null && landsOn({}, address, reached.pathname);
};

export const pageStoreOf = (store: MirrorAnswers["Service"], journal: Pick<Journal, "fenceOf" | "storable">, account: string) => {
  const markOf = (rule: StoredPageRule): Effect.Effect<PageMark> =>
    Effect.orDie(Effect.all({ own: journal.fenceOf(account, fenceOf(rule.entity, rowKey(rule))), entity: journal.fenceOf(account, scopeFenceOf(rule.entity)) }));

  return {
    markOf,
    stored: (rules: ReadonlyArray<StoredPageRule>, now: number) =>
      Effect.map(
        Effect.forEach(rules, (rule) =>
          Effect.gen(function* () {
            const held = Option.getOrUndefined(yield* store.get(account, rule.entity, rowKey(rule)));
            const body = held === undefined ? undefined : Option.getOrUndefined(decode(held.body));
            if (held === undefined || body === undefined || held.digest !== rule.digest || now >= held.readAt + rule.maxAgeMs || !landedAt(rule, body.page)) return [];
            const mark = yield* markOf(rule);
            return held.epoch === mark.own && body.changes === mark.entity ? [[rule.page, { read: body.page, readAt: held.readAt }] as const] : [];
          }),
        ),
        (found): ReadonlyMap<string, StoredPage> => new Map(found.flat()),
      ),
    keep: (rule: StoredPageRule, { read, readAt, end }: Loaded, { own, entity }: PageMark) =>
      Effect.gen(function* () {
        if (read.unsettled === true || !(yield* Effect.orDie(journal.storable(account, scopeFenceOf(rule.entity), entity)))) return;
        const fill = filled({ digest: rule.digest, body: encode({ page: read, changes: entity }), readAt, end, epoch: own, maxAgeMs: rule.maxAgeMs, scope: `${rule.entity}.${rule.page}`, text: "", attribution: { author: null } });
        yield* store.update(account, rule.entity, rowKey(rule), fill);
      }),
  };
};
