import { createHash } from "node:crypto";
import { collection, type Path, pathTo, type Press } from "@ownmcp.dev/browser/pointer";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { withUsed } from "@ownmcp.dev/core/pointer-store";
import type { StorageFull } from "@ownmcp.dev/mirror/storage-authority";
import { Context, Effect, Layer } from "effect";
import type { SqlError } from "effect/sql";
import type { OwnInstallation } from "./daemon.ts";
import { SettingsFile } from "./platform.ts";
import type { SettingsDevice } from "./settings.ts";

export type PathFor = (press: Press) => Effect.Effect<Path, CatalogError | StorageFull | SqlError.SqlError>;

export class Pointer extends Context.Service<Pointer, { readonly pathFor: PathFor }>()("ownmcp/engine/Pointer") {}

const habitsOf = (installation: string) => createHash("sha256").update(`pointer ${installation}`).digest().readUInt32BE(0);

const freshSeed = () => crypto.getRandomValues(new Uint32Array(1))[0] ?? 0;

export const makePathFor =
  (device: SettingsDevice, installation: OwnInstallation): PathFor =>
  (press) =>
    Effect.flatMap(installation, (id) => device.use((sql) => withUsed(sql, collection, (used) => pathTo({ ...press, habits: habitsOf(id), seed: freshSeed(), used }))));

export const layerPointer = (installation: OwnInstallation) => Layer.effect(Pointer)(Effect.map(SettingsFile, (file) => ({ pathFor: makePathFor(file, installation) })));
