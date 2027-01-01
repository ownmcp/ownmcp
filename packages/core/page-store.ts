import { landsOn, PageRead } from "@ownmcp.dev/format/page";
import type { Loaded } from "@ownmcp.dev/format/visits";
import { Effect, Option, Schema } from "effect";
import type { Journal } from "./journal.ts";
import { type EntityRef, fenceOf, filled, type MirrorAnswers } from "./mirror-answers.ts";

export interface PageRule {
  readonly page: string;
  readonly entity: string;
  readonly key: string;
  readonly address: string;
  readonly digest: string;
  readonly maxAgeMs: number;
}

export type StoredPage = Pick<Loaded, "read" | "readAt">;

const decode = Schema.decodeUnknownOption(PageRead);
const encode = Schema.encodeSync(Schema.toCodecJson(PageRead));

const rowKey = (page: string, key: string) => `${page}:${key.normalize("NFC").toLowerCase()}`;

const landedAt = ({ address }: PageRule, { landing }: PageRead) => {
  const reached = URL.parse(landing, address);
  return reached !== null && landsOn({}, address, reached.pathname);
};

const fenceAt = ({ page, entity, key }: PageRule) => fenceOf(entity, rowKey(page, key));

export const withPages = (pages: ReadonlyArray<Pick<PageRule, "page" | "entity">>, refs: ReadonlyArray<EntityRef>): ReadonlyArray<EntityRef> =>
  refs.flatMap((ref) => [ref, ...pages.flatMap(({ page, entity }) => (entity === ref.entity ? [{ entity, key: (input: Schema.Json) => rowKey(page, ref.key(input)) }] : []))]);

export const pageStoreOf = (store: MirrorAnswers["Service"], journal: Pick<Journal, "fenceOf" | "storable">, account: string) => {
  const epochOf = (rule: PageRule) => Effect.orDie(journal.fenceOf(account, fenceAt(rule)));

  return {
    epochOf,
    stored: (rules: ReadonlyArray<PageRule>, now: number) =>
      Effect.map(
        Effect.forEach(rules, (rule) =>
          Effect.gen(function* () {
            const held = Option.getOrUndefined(yield* store.get(account, rule.entity, rowKey(rule.page, rule.key)));
            if (held === undefined || held.digest !== rule.digest || now >= held.readAt + rule.maxAgeMs || held.epoch !== (yield* epochOf(rule))) return [];
            return Option.match(decode(held.body), { onNone: () => [], onSome: (read) => (landedAt(rule, read) ? [[rule.page, { read, readAt: held.readAt }] as const] : []) });
          }),
        ),
        (found): ReadonlyMap<string, StoredPage> => new Map(found.flat()),
      ),
    keep: (rule: PageRule, { read, readAt, end }: Loaded, epoch: number) =>
      Effect.gen(function* () {
        if (read.unsettled === true || !landedAt(rule, read) || !(yield* Effect.orDie(journal.storable(account, fenceAt(rule), epoch)))) return;
        const fill = filled({ digest: rule.digest, body: encode(read), readAt, end, epoch, maxAgeMs: rule.maxAgeMs, scope: `${rule.entity}.${rule.page}`, text: "", attribution: { author: null } });
        yield* store.update(account, rule.entity, rowKey(rule.page, rule.key), fill);
      }),
  };
};
