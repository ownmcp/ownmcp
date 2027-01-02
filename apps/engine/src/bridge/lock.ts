import { RecipeVersion, RegistryEntry } from "@ownmcp.dev/format/registry";
import { Result, Schema } from "effect";
import { type Build, targets } from "../version.ts";

export const lockFormat = "ownmcp-bridge-lock@1";
export const countingRule = "regular files of the archive";
export const npmRegistry = "https://registry.npmjs.org";

const matching = (pattern: RegExp) => Schema.String.check(Schema.isPattern(pattern));
const distinct = (values: readonly string[]) => new Set(values).size === values.length;

const packageName = String.raw`(?:@[A-Za-z0-9~-][A-Za-z0-9._~-]*/)?[A-Za-z0-9~-][A-Za-z0-9._~-]*`;
const Size = Schema.Int.check(Schema.isGreaterThan(0));

const Digest = matching(/^sha512:[0-9a-f]{128}$/u);

const Archive = Schema.Struct({ mediaType: Schema.Literal("application/gzip"), size: Size, digest: Digest });
export type Archive = typeof Archive.Type;

const WasmMember = Schema.Struct({ member: matching(/\.wasm$/u), mediaType: Schema.Literal("application/wasm"), size: Size, digest: Digest });
export type WasmMember = typeof WasmMember.Type;

export const isArchiveAddress = (name: string, address: string) => address.startsWith(`${npmRegistry}/${name}/-/`) && /^[A-Za-z0-9._~+-]+\.tgz$/u.test(address.slice(`${npmRegistry}/${name}/-/`.length));

const Placement = Schema.Struct({
  path: matching(new RegExp(`^node_modules/${packageName}(?:/node_modules/${packageName})*$`, "u")),
  name: matching(new RegExp(`^${packageName}$`, "u")),
  version: matching(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u),
  address: Schema.String,
  archive: Archive,
  files: Size,
  wasm: Schema.Array(WasmMember),
  targets: Schema.NonEmptyArray(Schema.Literals(targets)),
}).check(
  Schema.makeFilter(({ path, name }) => path.endsWith(`node_modules/${name}`), { expected: "a path that ends with the package name" }),
  Schema.makeFilter(({ address, name }) => isArchiveAddress(name, address), { expected: "an address of the package in the public npm registry" }),
  Schema.makeFilter(({ wasm }) => distinct(wasm.map(({ member }) => member)), { expected: "one descriptor for each WASM member" }),
  Schema.makeFilter((placement) => distinct(placement.targets), { expected: "each target once" }),
);
export type Placement = typeof Placement.Type;

export const mappingPin = {
  id: RegistryEntry.fields.id,
  version: RecipeVersion,
  repository: matching(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/u),
  commit: matching(/^[0-9a-f]{40}$/u),
  member: matching(/^(?:[A-Za-z0-9_@+-][A-Za-z0-9._@+-]*\/)*[A-Za-z0-9_@+-][A-Za-z0-9._@+-]*$/u),
  sha256: matching(/^[0-9a-f]{64}$/u),
} as const;

const Mapping = Schema.Union([
  Schema.Struct({
    ...mappingPin,
    library: Schema.Literal(true),
    placements: Schema.NonEmptyArray(Placement).check(Schema.makeFilter((placements) => distinct(placements.map(({ path }) => path.toLowerCase())), { expected: "each path once" })),
  }),
  Schema.Struct({ ...mappingPin, library: Schema.Literal(false), placements: Schema.Tuple([]) }),
]);

export const BridgeLock = Schema.Struct({
  format: Schema.Literal(lockFormat),
  counting: Schema.Literal(countingRule),
  mappings: Schema.NonEmptyArray(Mapping).check(Schema.makeFilter((mappings) => distinct(mappings.map(({ id }) => id)), { expected: "each bridge id once" })),
});
export type BridgeLock = typeof BridgeLock.Type;

export const decodeLock = Schema.decodeUnknownResult(Schema.fromJsonString(BridgeLock), { onExcessProperty: "error", errors: "all" });

export type LockedBridges = { readonly mappings: ReadonlyArray<BridgeLock["mappings"][number]> };

export const placementsOf = (lock: LockedBridges, id: string, target: Build["target"]): readonly Placement[] | undefined => {
  const mapping = lock.mappings.find((each) => each.id === id);
  const placements = mapping?.placements.filter(({ targets }: Placement) => targets.some((each) => each === target));
  return mapping?.library === true && placements?.length === 0 ? undefined : placements;
};

export const digestOfIntegrity = (integrity: string): Result.Result<string, string> => {
  const encoded = /^sha512-([A-Za-z0-9+/]{86}==)$/u.exec(integrity)?.[1];
  const bytes = Buffer.from(encoded ?? "", "base64");
  return encoded === undefined || bytes.toString("base64") !== encoded ? Result.fail("the integrity is no single sha512 value in canonical Base64") : Result.succeed(`sha512:${bytes.toString("hex")}`);
};
