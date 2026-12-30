import type { WriteList, WritePage } from "@ownmcp.dev/contracts/attempt";
import { startOf, writerOf } from "@ownmcp.dev/core/attempt";
import { grantDenied } from "@ownmcp.dev/core/grant";
import { DateTime, Effect } from "effect";
import { Installed } from "./accounts.ts";
import { WriteHistory, WriteJournal } from "./admission.ts";
import { Principal } from "./profiles.ts";
import { Registrations } from "./registrations.ts";
import { unknownAccount } from "./settings-actions.ts";

const pageLength = 20;

export const listWrites = ({ account, limit = pageLength, cursor }: WriteList) =>
  Effect.gen(function* () {
    if ((yield* Principal)._tag !== "Owner") return yield* Effect.fail(grantDenied);
    const { ever } = yield* Installed;
    const integrations = new Map((yield* ever).map((held) => [held.account, held.integration]));
    if (account !== undefined && !integrations.has(account)) return yield* Effect.fail(unknownAccount(account));
    const history = yield* WriteHistory;
    const page = yield* history.page({ limit, ...(account === undefined ? {} : { account }), ...(cursor === undefined ? {} : { cursor }) });
    const shown: WritePage = {
      writes: page.writes.map(({ scope, at, settledAt, ...write }) => ({
        ...write,
        integration: integrations.get(write.account) ?? null,
        by: writerOf(scope),
        at: DateTime.makeUnsafe(at),
        settledAt: settledAt === null ? null : DateTime.makeUnsafe(settledAt),
      })),
      cursor: page.cursor,
      ...(yield* (yield* Registrations).named),
      ...(yield* startOf(yield* WriteJournal)),
    };
    return shown;
  });
