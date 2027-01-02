import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { accountLayout, accountLayouts, type ProcessTable } from "@ownmcp.dev/browser/profile";
import { Clock, Duration, Effect, Option, Schema, Semaphore } from "effect";
import { removed } from "./browser-folder.ts";

export const keptUnused = Duration.days(14);

export interface SitePlace {
  readonly scope: string;
  readonly origin: string;
}

const prefix = "site-";

export const siteFolder = ({ scope, origin }: SitePlace) => `${prefix}${createHash("sha256").update(JSON.stringify([scope, origin])).digest("hex").slice(0, 32)}`;

const Kept = Schema.fromJsonString(Schema.Struct({ origin: Schema.String, usedAt: Schema.Number }));

const decoded = Schema.decodeUnknownOption(Kept);

export const siteProfiles = (data: string, table: ProcessTable) => {
  const sweeping = Semaphore.makeUnsafe(1);

  const fileOf = (folder: string) => path.join(accountLayout(data, folder).root, "site.json");

  const usedAt = (folder: string) =>
    Effect.sync(() => {
      try {
        return Option.getOrUndefined(decoded(readFileSync(fileOf(folder), "utf8")))?.usedAt;
      } catch {
        return undefined;
      }
    });

  const isKept = (folder: string) => Effect.map(usedAt(folder), (at) => at !== undefined);

  const stays = (folder: string, origin: string) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      Effect.try(() => {
        const file = fileOf(folder);
        mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        writeFileSync(`${file}.next`, JSON.stringify({ origin, usedAt: now }), { mode: 0o600 });
        renameSync(`${file}.next`, file);
      }),
    );

  const goes = (folder: string) =>
    Effect.suspend(() => {
      const layout = accountLayout(data, folder);
      return existsSync(layout.root) ? Effect.catch(removed(layout, table), () => Effect.logWarning("The browser profile of a recorded website could not be removed yet.")) : Effect.void;
    });

  const swept = (isInUse: (folder: string) => boolean) =>
    sweeping.withPermit(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        for (const { account: folder } of yield* accountLayouts(data)) {
          if (!folder.startsWith(prefix) || isInUse(folder)) continue;
          const at = yield* usedAt(folder);
          if (at === undefined || now - at > Duration.toMillis(keptUnused)) yield* goes(folder);
        }
      }),
    );

  const isLeftOver = (folder: string) => Effect.map(isKept(folder), (kept) => !kept && existsSync(accountLayout(data, folder).root));

  return { isKept, isLeftOver, stays, goes, swept };
};
