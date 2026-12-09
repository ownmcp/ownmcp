import { Schema } from "effect";

const matching = (pattern: RegExp) => Schema.String.check(Schema.isPattern(pattern));

const Sha256 = matching(/^[0-9a-f]{64}$/u);
const Commit = matching(/^[0-9a-f]{40}$/u);
const Version = matching(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u);
const FileName = matching(/^[A-Za-z0-9][A-Za-z0-9._+-]*$/u);
const Member = matching(/^(?:[A-Za-z0-9_@+-][A-Za-z0-9._@+-]*\/)*[A-Za-z0-9_@+-][A-Za-z0-9._@+-]*$/u);
const Url = matching(/^https:\/\/[^\s/]+\/\S+$/u);
const KeyId = matching(/^[0-9A-F]{16}$/u);
const BuildId = matching(/^[A-Za-z0-9._-]{1,64}$/u);
const Length = Schema.Int.check(Schema.isGreaterThan(0));
const Absent = { reason: Schema.NonEmptyString };

export const Target = Schema.Literals(["darwin-aarch64", "windows-x86_64", "linux-x86_64"]);
export type Target = typeof Target.Type;

export const Kind = Schema.Literals(["dmg", "app", "nsis", "deb"]);
export type Kind = typeof Kind.Type;

export const kindsOf = {
  "darwin-aarch64": ["dmg", "app"],
  "windows-x86_64": ["nsis"],
  "linux-x86_64": ["deb"],
} as const satisfies Record<Target, readonly Kind[]>;

export const updaterKinds: ReadonlySet<Kind> = new Set(["app", "nsis", "deb"]);

export const buildMarker = (target: Target, buildId: string) => `ownmcp-build:${target}:${buildId}`;

const Signatures = Schema.Struct({
  native: Schema.TaggedUnion({ Absent, DeveloperId: { teamId: matching(/^[A-Z0-9]{10}$/u) } }),
  notary: Schema.TaggedUnion({ Absent, Accepted: { submissionId: matching(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u) } }),
  detached: Schema.TaggedUnion({ Absent, Minisign: { keyId: KeyId, file: FileName } }),
});

const Artifact = Schema.Struct({ kind: Kind, file: FileName, url: Url, length: Length, sha256: Sha256, signatures: Signatures });
export type Artifact = typeof Artifact.Type;

const Pinned = { member: Member, sha256: Sha256 };

const Binding = Schema.TaggedUnion({
  Absent,
  Bound: {
    lock: Schema.Struct(Pinned),
    mappings: Schema.NonEmptyArray(Schema.Struct({ repository: matching(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/u), commit: Commit, ...Pinned })),
  },
});
export type Binding = typeof Binding.Type;

const Build = Schema.Struct({
  target: Target,
  buildId: BuildId,
  identity: Schema.NonEmptyString,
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
