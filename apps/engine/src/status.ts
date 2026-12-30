import fs from "node:fs";
import path from "node:path";
import type { Output } from "@ownmcp.dev/actions/registry";
import type { RegistryShown } from "@ownmcp.dev/contracts/grant";
import { DateTime, Effect, Option } from "effect";
import { guidesBeside } from "./guides.ts";
import { Principal } from "./profiles.ts";
import { RecipeRegistry, type RegistryRound } from "./registry.ts";
import { version } from "./version.ts";

const named = (program: string) => (process.platform === "win32" ? `${program}.exe` : program);

const installed = (executable: string) => {
  const engine = fs.realpathSync.native(executable);
  return path.basename(engine) === named("ownmcp-engine") ? engine : undefined;
};

const beside = (executable: string, program: string) => {
  const engine = installed(executable);
  if (engine === undefined) return undefined;
  const file = path.join(path.dirname(engine), named(program));
  return fs.existsSync(file) ? file : undefined;
};

export const commandBeside = (executable: string) => {
  const command = beside(executable, "ownmcp");
  return command === undefined ? {} : { command };
};

export const stdioBeside = (executable: string) => beside(executable, "ownmcp-stdio");

export const nativeHostBeside = (executable: string) => beside(executable, "ownmcp-native-host");

const guidesOf = (executable: string) => {
  const engine = installed(executable);
  const guides = engine === undefined ? {} : guidesBeside(engine);
  return Object.keys(guides).length === 0 ? {} : { guides };
};

const registryShown = ({ checkedAt, failure, sites }: RegistryRound): RegistryShown => ({
  ...(checkedAt === undefined ? {} : { checkedAt: DateTime.makeUnsafe(checkedAt) }),
  ...(failure === undefined ? {} : { failure }),
  integrations: sites.map(({ name, ...site }) => ({ ...site, label: name })),
});

export const refreshRegistry = Effect.flatMap(RecipeRegistry, ({ refreshed }) => Effect.map(refreshed, registryShown));

export const showStatus = (): Effect.Effect<Output<"status show">, never, Principal> =>
  Effect.gen(function* () {
    const { round: current } = yield* RecipeRegistry;
    const round = (yield* Principal)._tag === "Owner" ? yield* current : Option.none();
    return { version, ...commandBeside(process.execPath), ...guidesOf(process.execPath), ...(Option.isSome(round) ? { registry: registryShown(round.value) } : {}) };
  });
