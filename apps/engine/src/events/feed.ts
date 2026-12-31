import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { FeedChange, FeedEntity, FeedHead, FeedRead, FeedSnapshot, Gap } from "@ownmcp.dev/contracts/feed";
import { type Authorities, grantDenied, owner, principalOf, type Resource } from "@ownmcp.dev/core/grant";
import { type ChangeItem, changes, entities, type EntityCursor, type EntityItem, head } from "@ownmcp.dev/mirror/changelog";
import { Context, Data, Effect, Layer, Result } from "effect";
import type { SqlClient, SqlError } from "effect/sql";
import { AccountSource, Recipes } from "../accounts.ts";
import { PlatformTools } from "../admission.ts";
import { Mirror, type OwnInstallation, storeLockedBy } from "../daemon.ts";
import { AuthorityGate, type Side } from "../gate.ts";
import { GrantAuthority } from "../grant-generation.ts";
import { Offered, recipeOf } from "../offered.ts";
import { DeviceStores } from "../platform.ts";
import { type OpenKinds, openKinds, sees } from "../policy.ts";
import { type ActionCaller, type Assistant, stdio, tailscale } from "../profiles.ts";
import type { Feed, Rank } from "./delivered.ts";
import { pageOf } from "./page.ts";
import { makePositions, type Opened, type Place, type Positions, type Reader } from "./position.ts";

class Refused extends Data.TaggedError("Refused")<{ readonly error: CatalogError }> {}

type Held = Pick<Authorities, "accounts" | "tools">;

type Checked = OpenKinds & { readonly reader: Reader; readonly installation: string; readonly grant: number };

type Retained = Place & { readonly retained: number };

type Cut = { readonly read: SqlClient.SqlClient; readonly log: Retained; readonly checked: Checked; readonly positions: Positions };

export type Shown = Exclude<ChangeItem, { readonly _tag: "gap" }>;

type Work<A> = (cut: Cut) => Effect.Effect<A, Refused | SqlError.SqlError>;

export type ReadCut = {
  readonly page: FeedRead;
  readonly rows: ReadonlyArray<Shown>;
  readonly positionAt: (sequence: number) => string;
  readonly head: Place;
  readonly integration: string;
  readonly grant: number;
};

export type Feeds = {
  readonly read: (caller: ActionCaller, request: { readonly account: string; readonly after: string; readonly limit?: number }) => Effect.Effect<ReadCut, CatalogError>;
  readonly snapshot: (caller: ActionCaller, request: { readonly account: string; readonly continuation?: string }) => Effect.Effect<FeedSnapshot, CatalogError>;
  readonly head: (caller: ActionCaller, account: string, delivered?: (now: Rank) => number | undefined) => Effect.Effect<FeedHead, CatalogError>;
  readonly granted: (caller: ActionCaller) => Effect.Effect<ReadonlyArray<Feed>>;
};

const closed = Effect.fail<CatalogError>({ _tag: "StoreLocked" });

export const Feeds = Context.Reference<Feeds>("ownmcp/engine/Feeds", { defaultValue: () => ({ read: () => closed, snapshot: () => closed, head: () => closed, granted: () => Effect.succeed([]) }) });

const refuse = (error: CatalogError) => Effect.fail(new Refused({ error }));

const paused: CatalogError = { _tag: "AccountPaused" };

const unusable = (field: "after" | "continuation"): CatalogError => ({
  _tag: "InputInvalid",
  details: [{ origin: "core", text: `${field} is no value that OwnMCP gave to you for this account.` }],
  paths: [`/${field}`],
});

const smallestBatch = 16;
const largestBatch = 256;

const inBatches = <Row, State, E>(start: State, load: (state: State, limit: number) => Effect.Effect<{ readonly rows: ReadonlyArray<Row>; readonly next: State | undefined }, E>) => {
  let state: State | undefined = start;
  let limit = smallestBatch;
  let rows: ReadonlyArray<Row> = [];
  let index = 0;
  return Effect.gen(function* () {
    while (index >= rows.length) {
      if (state === undefined) return undefined;
      const loaded: { readonly rows: ReadonlyArray<Row>; readonly next: State | undefined } = yield* load(state, limit);
      ({ rows, next: state } = loaded);
      index = 0;
      limit = Math.min(limit * 2, largestBatch);
    }
    return rows[index++];
  });
};

type Lost = Extract<ChangeItem, { readonly _tag: "gap" }>;

const releases = ({ accepted }: OpenKinds) => {
  const pairs = new Set(accepted.map(({ digest, entity }) => JSON.stringify([digest, entity])));
  return ({ removed, digest, kind }: EntityItem) => removed || pairs.has(JSON.stringify([digest, kind]));
};

const contentOf = ({ kind, id, body }: EntityItem) => (body === null ? { kind, id, removed: true as const } : { kind, id, removed: false as const, body });

const markerOf = ({ kind, id, removed }: EntityItem) => ({ kind, id, removed, skipped: "ResultTooLarge" as const });

const judged = <Found extends Opened>({ log, positions }: Cut, found: Found | undefined, field: "after" | "continuation"): Effect.Effect<Found, Refused> => {
  if (found === undefined) return refuse(unusable(field));
  const expired = refuse({ _tag: "EventHistoryExpired", restartFrom: positions.position(log) });
  if (!found.current) return expired;
  if (found.generation !== log.generation) return refuse({ _tag: "EventRangeUnavailable", reason: "log_retired", logGeneration: log.generation });
  return found.sequence > log.sequence || found.sequence < log.retained ? expired : Effect.succeed(found);
};

const gapAfter = ({ log: { generation }, positions }: Cut, { sequence, end }: Lost): Gap => {
  const after = positions.position({ generation, sequence: sequence - 1 });
  if (end === null) return { after, sourceExtent: "unknown" };
  const beyond = positions.position({ generation, sequence });
  return { after, resumeAfterGap: beyond, sourceExtent: { through: beyond } };
};

export const readPage =
  (after: string, most?: number): Work<ReadCut> =>
  (cut) =>
    Effect.gen(function* () {
      const { read, log, checked, positions } = cut;
      const { sequence: start } = yield* judged(cut, positions.openPosition(after), "after");
      const isReleased = releases(checked);
      let lost: Lost | undefined;
      const pull = inBatches(start, (cursor: number, limit) =>
        Effect.map(changes(read, { after: cursor, through: log.sequence, kinds: checked.open, limit }), ({ items, complete }) => {
          lost = checked.open.length === 0 ? undefined : items.find((item) => item._tag === "gap");
          const end = lost?.sequence ?? Infinity;
          const rows = items.filter((item): item is Shown => item._tag !== "gap" && item.sequence < end && isReleased(item));
          return { rows, next: lost !== undefined || complete >= log.sequence ? undefined : complete };
        }),
      );
      const positionAt = (sequence: number) => positions.position({ generation: log.generation, sequence });
      const at = (sequence: number) => ({ position: positionAt(sequence), sequence, logGeneration: log.generation });
      const headOf = (row: Shown) => (row._tag === "event" ? { _tag: row._tag, ...at(row.sequence), projection: row.projection } : { _tag: row._tag, ...at(row.sequence) });
      const { page, envelope, rows } = yield* pageOf<Shown, FeedChange, Omit<FeedRead, "items">, FeedRead, SqlError.SqlError, never>(pull, {
        whole: (row) => ({ ...headOf(row), ...contentOf(row) }),
        marker: (row) => ({ ...headOf(row), ...markerOf(row) }),
        envelope: (_last, next) => {
          const around = { ...at((next?.sequence ?? (lost === undefined ? log.sequence + 1 : lost.sequence)) - 1), notSearched: checked.closed };
          return next === undefined && lost !== undefined ? { ...around, gap: gapAfter(cut, lost) } : around;
        },
        page: (items, around) => ({ items, ...around }),
      }, most);
      if (envelope.gap !== undefined && envelope.sequence === start) return yield* refuse({ _tag: "EventRangeUnavailable", reason: "source_gap", gap: envelope.gap });
      return { page, rows, positionAt, head: { generation: log.generation, sequence: log.sequence }, integration: checked.reader.integration, grant: checked.grant };
    });

export const snapshotPage =
  (continuation: string | undefined): Work<FeedSnapshot> =>
  (cut) =>
    Effect.gen(function* () {
      const { read, log, checked, positions } = cut;
      const from = continuation === undefined ? undefined : yield* judged(cut, positions.openContinuation(continuation), "continuation");
      const noted: Place = { generation: log.generation, sequence: from?.sequence ?? log.sequence };
      const isReleased = releases(checked);
      const pull = inBatches({ after: from?.after }, ({ after }: { readonly after: EntityCursor | undefined }, limit) =>
        Effect.map(entities(read, { after, kinds: checked.open, limit }), ({ items, examined, done }) => ({ rows: items.filter(isReleased), next: done ? undefined : { after: examined } })),
      );
      const { page } = yield* pageOf<EntityItem, FeedEntity, Omit<FeedSnapshot, "entities">, FeedSnapshot, SqlError.SqlError, never>(pull, {
        whole: (row) => ({ sequence: row.sequence, ...contentOf(row) }),
        marker: (row) => ({ sequence: row.sequence, ...markerOf(row) }),
        envelope: (last, next) => ({
          position: positions.position(noted),
          sequence: noted.sequence,
          logGeneration: noted.generation,
          notSearched: checked.closed,
          continuation: last === undefined || next === undefined ? null : positions.continuation(noted, last),
        }),
        page: (listed, around) => ({ entities: listed, ...around }),
      });
      return page;
    });

const headOf =
  (delivered: (now: Rank) => number | undefined): Work<FeedHead> =>
  ({ log: { generation, sequence, retained }, positions, checked }) => {
    const reached = delivered({ logGeneration: generation, grant: checked.grant });
    const at = (place: number) => positions.position({ generation, sequence: place });
    return Effect.succeed({ _tag: "head", head: at(sequence), retained: at(retained), logGeneration: generation, delivered: reached === undefined ? null : at(reached) });
  };

const ownerGrant = 0;

const resourcesOf = (enrolled: ReadonlyArray<{ readonly account: string; readonly integration: string }>) => enrolled.map(({ account, integration }): Resource => ({ kind: "account", account, integration }));

const plain: Side = (work) => work;

const assistantOf = (caller: Assistant) => (caller._tag === "Profile" ? stdio(caller.profile) : tailscale(caller));

export const makeFeeds = Effect.fnUntraced(function* (ownInstallation: OwnInstallation) {
  const gate = yield* AuthorityGate;
  const authority = yield* GrantAuthority;
  const source = yield* AccountSource;
  const offered = yield* Offered;
  const recipes = yield* Recipes;
  const platform = yield* PlatformTools;
  const mirror = yield* Mirror;
  const { resume } = yield* DeviceStores;

  const rightsOf = (caller: ActionCaller) =>
    Effect.gen(function* () {
      if (caller._tag === "Owner") return { reader: { surface: "cli", principal: { entry: "owner" } }, grant: ownerGrant, over: (held: Held): Authorities => ({ ...held, principal: owner }) } as const;
      const principal = assistantOf(caller);
      const { grant, generation } = yield* authority.current(principal);
      const acting = principalOf(principal);
      if (generation === undefined || Result.isFailure(acting)) return yield* refuse(grantDenied);
      return { reader: { surface: "mcp", principal }, grant: generation, over: (held: Held): Authorities => ({ ...held, principal: acting.success, grant }) } as const;
    });

  const checkedFor = (caller: ActionCaller, account: string): Effect.Effect<Checked, Refused> =>
    Effect.gen(function* () {
      const { reader, grant, over } = yield* rightsOf(caller);
      const [enrolled, offers, tools] = yield* Effect.all([source.current, offered.current, platform.current]);
      const row = enrolled.find((each) => each.account === account);
      const current = over({ accounts: resourcesOf(enrolled), tools });
      if (row === undefined || !sees(current, account)) return yield* refuse(grantDenied);
      if (row.paused) return yield* refuse(paused);
      const { integration } = row;
      const offer = offers.find(({ provider, tools: offeredTools }) => provider.id === integration && Result.isSuccess(offeredTools));
      const recipe = offer === undefined ? undefined : recipeOf(offer.provider);
      if (recipe === undefined) return yield* refuse(recipes.missing(integration));
      const installation = yield* Effect.mapError(ownInstallation, (error) => new Refused({ error }));
      return { ...openKinds(current, account, recipe), reader: { ...reader, integration, account }, installation, grant };
    });

  const heldFor = (caller: ActionCaller): Side => (caller._tag === "Owner" ? plain : gate.holding(assistantOf(caller)));

  const answered = <A>(caller: ActionCaller, account: string, work: Work<A>): Effect.Effect<A, CatalogError> =>
    Effect.flatMap(Effect.result(resume), (reopened) =>
      heldFor(caller)(
        Effect.gen(function* () {
          yield* checkedFor(caller, account);
          const state = yield* mirror.current;
          if (state._tag === "Absent") return yield* refuse(grantDenied);
          if (state._tag === "Unavailable") return yield* Result.isFailure(reopened) ? refuse(reopened.failure) : Effect.fail(state.cause);
          return yield* state.handles.borrow(account, ({ read }) =>
            read.withTransaction(
              Effect.gen(function* () {
                const { generation, sequence } = yield* head(read);
                if (generation === null) return yield* Effect.die(new Error("The change log of this account has no generation."));
                const checked = yield* checkedFor(caller, account);
                const positions = makePositions(state.positionSecret, checked.reader, { installation: checked.installation, grant: checked.grant, kinds: checked.open, accepted: checked.accepted });
                return yield* work({ read, log: { generation, sequence, retained: 0 }, checked, positions });
              }),
            ),
          );
        }),
      ),
    ).pipe(Effect.mapError((error) => (error instanceof Refused ? error.error : storeLockedBy(error))));

  const feeds: Feeds = {
    read: (caller, { account, after, limit }) => answered(caller, account, readPage(after, limit)),
    snapshot: (caller, { account, continuation }) => answered(caller, account, snapshotPage(continuation)),
    head: (caller, account, delivered = () => undefined) => answered(caller, account, headOf(delivered)),
    granted: (caller) =>
      Effect.matchEffect(rightsOf(caller), {
        onFailure: () => Effect.succeed([]),
        onSuccess: ({ over }) => Effect.map(source.current, (enrolled) => enrolled.flatMap(({ account, integration }) => (sees(over({ accounts: resourcesOf(enrolled), tools: [] }), account) ? [{ integration, account }] : []))),
      }),
  };
  return feeds;
});

export const layerFeeds = (installation: OwnInstallation) => Layer.effect(Feeds)(makeFeeds(installation));
