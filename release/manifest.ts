import { Schema } from "effect";
import { mappingPin } from "../apps/engine/src/bridge/lock.ts";
import { kinds, targets } from "./targets.ts";

const matching = (pattern: RegExp) => Schema.String.check(Schema.isPattern(pattern));

const Sha256 = matching(/^[0-9a-f]{64}$/u);
const Commit = matching(/^[0-9a-f]{40}$/u);
const Version = matching(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u);
const FileName = matching(/^[A-Za-z0-9][A-Za-z0-9._+-]*$/u);
const Member = matching(/^(?:[A-Za-z0-9_@+-][A-Za-z0-9._@+-]*\/)*[A-Za-z0-9_@+-][A-Za-z0-9._@+-]*$/u);
const Url = matching(/^https:\/\/[^\s/]+\/\S+$/u);
const KeyId = matching(/^[0-9A-F]{16}$/u);
const BuildId = matching(/^[A-Za-z0-9._-]{1,64}$/u);
const Mode = Schema.Literals(["0644", "0755"]);
const Length = Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(2 ** 31 - 1));
const Absent = { reason: Schema.NonEmptyString };

export const Target = Schema.Literals(targets);
export const Kind = Schema.Literals(kinds);

const Signatures = Schema.Struct({
  native: Schema.TaggedUnion({ Absent, DeveloperIdRecord: { teamId: matching(/^[A-Z0-9]{10}$/u) } }),
  notary: Schema.TaggedUnion({ Absent, AcceptedRecord: { submissionId: matching(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u) } }),
  detached: Schema.TaggedUnion({ Absent, Minisign: { keyId: KeyId, file: FileName } }),
});

const Artifact = Schema.Struct({ kind: Kind, file: FileName, url: Url, length: Length, sha256: Sha256, signatures: Signatures });
export type Artifact = typeof Artifact.Type;

const Pinned = { member: Member, sha256: Sha256 };

const Binding = Schema.TaggedUnion({
  Absent,
  Bound: {
    lock: Schema.Struct(Pinned),
    mappings: Schema.NonEmptyArray(Schema.Struct(mappingPin)),
  },
});

const InventoryItem = Schema.Struct({ member: Member, mode: Schema.optionalKey(Mode), sha256: Schema.optionalKey(Sha256) });

const Build = Schema.Struct({
  target: Target,
  buildId: BuildId,
  identity: Schema.NonEmptyString,
  inventory: Schema.NonEmptyArray(InventoryItem),
  bridges: Schema.Array(mappingPin.id),
  binding: Binding,
  artifacts: Schema.NonEmptyArray(Artifact),
});
export type Build = typeof Build.Type;

export const Manifest = Schema.Struct({
  format: Schema.Literal("ownmcp-release-manifest@1"),
  product: Schema.Literal("ownmcp/ownmcp"),
  component: Schema.Literal("desktop"),
  version: Version,
  tag: matching(/^v\S+$/u),
  commit: Commit,
  updaterKey: Schema.TaggedUnion({ Absent, Minisign: { keyId: KeyId, publicKey: matching(/^RW[A-Za-z0-9+/]{54}$/u) } }),
  feed: Schema.TaggedUnion({ Absent, Static: { channel: Schema.Literal("stable") } }),
  builds: Schema.NonEmptyArray(Build),
});
export type Manifest = typeof Manifest.Type;

export const decodeManifest = Schema.decodeUnknownResult(Schema.fromJsonString(Manifest), { onExcessProperty: "error", errors: "all" });
