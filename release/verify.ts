import { createPublicKey, verify as verifyEd25519 } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { Option, Result, Schema } from "effect";
import { type BridgeLock, decodeLock } from "../apps/engine/src/bridge/lock.ts";
import { companionMarker, productionOrigin, registrationFile } from "../apps/engine/src/companion-origin.ts";
import { appRoot, codeDirectoryOf, controlFields, type Entry, type Extractor, gunzip, latin1, limits, machineOf, type Payload, peOf, plistDict, sevenZip, unar, unpack, untar } from "./formats.ts";
import { type Artifact, type Build, decodeManifest, type Manifest } from "./manifest.ts";
import { isBridgeId } from "./registry/bridge-ids.ts";
import { buildMarker, type Kind, kindsOf, type Requirement, type Required, required, updaterKinds } from "./targets.ts";

const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const octalMode = (mode: number | undefined) => (mode === undefined ? "none" : `0${mode.toString(8).padStart(3, "0")}`);

const spki = Buffer.from("302a300506032b6570032100", "hex");
const ed25519 = (key: Uint8Array, message: Uint8Array, signature: Uint8Array) =>
  signature.length === 64 && verifyEd25519(null, message, createPublicKey({ key: Buffer.concat([spki, key]), format: "der", type: "spki" }), signature);
const keyIdOf = (bytes: Uint8Array) => Buffer.from(bytes).reverse().toString("hex").toUpperCase();

type PublicKey = { readonly keyId: string; readonly key: Uint8Array };

export const publicKeyOf = (line: string): PublicKey | undefined => {
  const raw = Buffer.from(line, "base64");
  return raw.length === 42 && latin1(raw, 0, 2) === "Ed" ? { keyId: keyIdOf(raw.subarray(2, 10)), key: raw.subarray(10) } : undefined;
};

export const minisignProblem = (encoded: string, signed: Uint8Array, key: PublicKey): string | undefined => {
  const [, signatureLine, trustedLine, globalLine] = Buffer.from(encoded.trim(), "base64").toString("utf8").split("\n");
  const signature = Buffer.from(signatureLine ?? "", "base64");
  const trusted = trustedLine?.startsWith("trusted comment: ") ? trustedLine.slice("trusted comment: ".length) : undefined;
  if (signature.length !== 74 || trusted === undefined || globalLine === undefined) return "is no minisign signature";
  const algorithm = latin1(signature, 0, 2);
  if (algorithm !== "Ed" && algorithm !== "ED") return `uses the unknown algorithm ${algorithm}`;
  const keyId = keyIdOf(signature.subarray(2, 10));
  if (keyId !== key.keyId) return `names the key ${keyId}, and the authorized key is ${key.keyId}`;
  const message = algorithm === "ED" ? new Bun.CryptoHasher("blake2b512").update(signed).digest() : signed;
  if (!ed25519(key.key, message, signature.subarray(10))) return "does not verify the staged bytes";
  if (!ed25519(key.key, Buffer.concat([signature.subarray(10), Buffer.from(trusted, "utf8")]), Buffer.from(globalLine, "base64"))) {
    return "does not verify its trusted comment";
  }
  return undefined;
};

const compare = (field: string, actual: unknown, wanted: string) =>
  actual === undefined ? [`${field} is absent.`] : actual === wanted ? [] : [`${field} is ${JSON.stringify(actual)}, and the manifest requires ${wanted}.`];

const companionPattern = /ownmcp-companion:(?:none|chrome-extension:\/\/[a-p]{32}\/)/gu;
const markerPattern = /ownmcp-build:(?:darwin-aarch64|windows-x86_64|linux-x86_64|development):[A-Za-z0-9._-]{1,64}/gu;

type Mapping = Omit<BridgeLock["mappings"][number], "placements">;
const mappingList = (mappings: readonly Mapping[]) => JSON.stringify(mappings.map(({ id, version, repository, commit, member, sha256: digest }) => [id, version, repository, commit, member, digest]).sort());

const bridgeFile = /(?:^|\/)(?:bridge\.lock\.json|mappings)(?:\/|$)/iu;
const lockName = /(?:^|\/)bridge\.lock\.json$/u;
const mappingName = /(?:^|\/)mappings\/[^/]+$/u;

type Layout = { readonly executables: readonly string[]; readonly engine: string; readonly machine: string };

const layoutOf = (directory: string, shell: string, suffix: string, machine: string): Layout => {
  const at = (name: string) => `${directory}${name}${suffix}`;
  return { executables: [at(shell), at("ownmcp"), at("ownmcp-stdio"), at("ownmcp-native-host"), at("ownmcp-engine")], engine: at("ownmcp-engine"), machine };
};

const decodeRegistration = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ allowed_origins: Schema.Array(Schema.String) })));

const fileOf = (payload: Payload, member: string) => {
  const entry = payload.get(member);
  return entry?.type === "file" ? entry : undefined;
};

const payloadProblems = (payload: Payload, layout: Layout, build: Build, release: readonly Requirement[]): string[] => {
  const problems: string[] = [];
  for (const member of layout.executables) {
    const entry = fileOf(payload, member);
    const machine = entry === undefined ? undefined : machineOf(entry.bytes);
    if (machine === undefined) problems.push(`${member} is missing from the payload.`);
    else if (machine !== layout.machine) problems.push(`${member} is ${machine}, and the target ${build.target} requires ${layout.machine}.`);
  }
  const engine = fileOf(payload, layout.engine);
  if (engine !== undefined) {
    const embedded = latin1(engine.bytes);
    const marks = [
      { pattern: markerPattern, wanted: buildMarker(build.target, build.buildId), source: "manifest", one: "build identity", many: "build identities" },
      { pattern: companionPattern, wanted: companionMarker(productionOrigin), source: "release", one: "mark of its browser extension", many: "marks of a browser extension" },
    ];
    for (const { pattern, wanted, source, one, many } of marks) {
      const found = [...new Set(embedded.match(pattern))];
      if (found.length === 0) problems.push(`${layout.engine} embeds no ${one}.`);
      else if (found.length > 1) problems.push(`${layout.engine} embeds several ${many}: ${found.join(", ")}.`);
      else if (found[0] !== wanted) problems.push(`${layout.engine} embeds ${found[0]}, and the ${source} requires ${wanted}.`);
    }
  }
  for (const [member, entry] of payload) {
    if (entry.type === "directory" || path.posix.basename(member) !== registrationFile) continue;
    const named = entry.type === "file" ? Option.getOrUndefined(decodeRegistration(Buffer.from(entry.bytes).toString("utf8")))?.allowed_origins : undefined;
    if (productionOrigin === undefined || named?.length !== 1 || named[0] !== productionOrigin) problems.push(`${member} opens OwnMCP to ${named?.join(", ") ?? "an unreadable list of extensions"}, and the release requires ${productionOrigin ?? "none"}.`);
  }
  const listed = new Map(build.inventory.map((item) => [item.member, item]));
  const demanded = new Map(release.map((item) => [item.member, item]));
  for (const member of new Set([...demanded.keys(), ...listed.keys()])) {
    const entry = fileOf(payload, member);
    if (entry === undefined) {
      problems.push(`${member} is missing from the payload.`);
      continue;
    }
    for (const [source, item] of [["release", demanded.get(member)], ["inventory", listed.get(member)]] as const) {
      if (item?.mode !== undefined && octalMode(entry.mode) !== item.mode) problems.push(`${member} has the mode ${octalMode(entry.mode)}, and the ${source} requires ${item.mode}.`);
      const digest = item?.sha256 === undefined ? undefined : sha256(entry.bytes);
      if (digest !== item?.sha256) problems.push(`${member} has SHA-256 ${digest}, and the ${source} requires ${item?.sha256}.`);
    }
  }
  for (const [member, entry] of payload) {
    if (entry.type === "file" && !listed.has(member)) problems.push(`${member} is in the payload, and the inventory does not list it.`);
  }
  const bound = new Set(build.binding._tag === "Bound" ? [build.binding.lock, ...build.binding.mappings].map(({ member }) => member) : []);
  for (const [member, entry] of payload) {
    if (entry.type !== "directory" && bridgeFile.test(member) && !bound.has(member)) problems.push(`${member} belongs to a bridge, and the binding does not name it.`);
  }
  if (build.binding._tag === "Bound") {
    const { lock, mappings } = build.binding;
    if (!lockName.test(lock.member)) problems.push(`${lock.member} is the bridge lock of the binding, and its name has to be bridge.lock.json.`);
    for (const { member } of mappings) if (!mappingName.test(member)) problems.push(`${member} is a mapping of the binding, and it has to stand in the folder mappings.`);
    for (const pinned of [lock, ...mappings]) {
      const entry = fileOf(payload, pinned.member);
      const digest = entry === undefined ? undefined : sha256(entry.bytes);
      if (digest === undefined) problems.push(`${pinned.member} is missing from the payload.`);
      else if (digest !== pinned.sha256) problems.push(`${pinned.member} has SHA-256 ${digest}, and the binding records ${pinned.sha256}.`);
    }
    const entry = fileOf(payload, lock.member);
    const decoded = entry === undefined ? undefined : decodeLock(Buffer.from(entry.bytes).toString("utf8"));
    if (decoded !== undefined && Result.isFailure(decoded)) problems.push(`${lock.member} is no bridge lock: ${decoded.failure.message}`);
    else if (decoded !== undefined) {
      const directory = path.posix.dirname(lock.member);
      const named = mappingList(decoded.success.mappings.map((mapping) => ({ ...mapping, member: path.posix.join(directory, mapping.member) })));
      for (const { id, placements } of decoded.success.mappings) {
        if (!placements.some(({ targets }) => targets.includes(build.target))) problems.push(`${lock.member} has no placement of the bridge ${id} for ${build.target}.`);
      }
      if (named !== mappingList(mappings)) problems.push(`${lock.member} names the mappings ${named}, and the binding records ${mappingList(mappings)}.`);
    }
  }
  return problems;
};

const appShell = "ownmcp-desktop";

const appProblems = (payload: Payload, build: Build, artifact: Artifact, manifest: Manifest, release: readonly Requirement[]): string[] => {
  const plist = fileOf(payload, "Contents/Info.plist");
  if (plist === undefined) return ["Contents/Info.plist is missing from the payload."];
  const fields = plistDict(Buffer.from(plist.bytes).toString("utf8"));
  const executable = fields.get("CFBundleExecutable");
  const layout = layoutOf("Contents/MacOS/", appShell, "", "macho/arm64");
  const problems = [
    ...(executable === appShell ? [] : [`CFBundleExecutable is ${JSON.stringify(executable ?? null)}, and the app must start Contents/MacOS/${appShell}.`]),
    ...compare("CFBundleShortVersionString", fields.get("CFBundleShortVersionString"), manifest.version),
    ...compare("CFBundleIdentifier", fields.get("CFBundleIdentifier"), build.identity),
    ...payloadProblems(payload, layout, build, release),
  ];
  const native = artifact.signatures.native;
  const machO = (member: string, accepts: (machine: string) => boolean) => {
    const binary = fileOf(payload, member);
    return binary !== undefined && accepts(machineOf(binary.bytes)) ? [{ member, bytes: binary.bytes }] : [];
  };
  const signed = [
    ...layout.executables.flatMap((member) => machO(member, (machine) => machine === layout.machine)),
    ...[...payload.keys()]
      .filter((member) => member.startsWith("Contents/Frameworks/"))
      .toSorted()
      .flatMap((member) => machO(member, (machine) => machine.startsWith("macho/"))),
  ];
  for (const { member, bytes } of signed) {
    const directory = codeDirectoryOf(bytes);
    const developer = directory !== undefined && directory.cms && !directory.adhoc;
    if (native._tag === "Absent" && directory === undefined) problems.push(`${member} holds no code signature, and an unsigned candidate requires an ad hoc signature.`);
    if (native._tag === "Absent" && developer) problems.push(`${member} holds a CMS code signature blob that the manifest does not record.`);
    if (native._tag === "Absent" && directory !== undefined && !developer && (!directory.adhoc || directory.cms || directory.teamId !== undefined)) {
      problems.push(`${member} holds a code signature that is not plain ad hoc, and an unsigned candidate requires one without a team or CMS blob.`);
    }
    if (native._tag === "DeveloperIdRecord" && !developer) problems.push(`${member} holds no CMS code signature blob, and the manifest records the Developer ID team ${native.teamId}.`);
    if (native._tag === "DeveloperIdRecord" && developer && directory.teamId !== native.teamId) {
      problems.push(`${member} names the team ${directory.teamId ?? "none"} in its code directory, and the manifest records ${native.teamId}.`);
    }
  }
  return problems;
};

export type Tools = { readonly extractor: Extractor; readonly required: Required; readonly expanded: number };

type Inspection = { readonly problems: readonly string[]; readonly payload?: Payload };
type Inspect = (file: string, bytes: Uint8Array, build: Build, artifact: Artifact, manifest: Manifest) => Inspection;

const inspectors = ({ extractor, required: release, expanded }: Tools): Record<Kind, Inspect> => ({
  dmg: (file, bytes, build, artifact, manifest) => {
    if (latin1(bytes, bytes.length - 512, 4) !== "koly") return { problems: ["the file is no UDIF disk image."] };
    const payload = unpack(extractor, file, { include: ["*/*.app"], root: appRoot, sizes: true }, expanded);
    return { problems: appProblems(payload, build, artifact, manifest, release[build.target]), payload };
  },
  app: (_file, bytes, build, artifact, manifest) => {
    const entries = untar(gunzip(bytes));
    const roots = [...new Set([...entries.keys()].map((name) => name.split("/", 1)[0] ?? ""))];
    const [root] = roots;
    if (roots.length !== 1 || root === undefined || !root.endsWith(".app") || entries.get(root)?.type === "file" || entries.get(root)?.type === "link") {
      return { problems: ["the archive does not hold exactly one .app bundle."] };
    }
    const payload = new Map([...entries].flatMap(([name, entry]) => (name === root ? [] : [[name.slice(root.length + 1), entry] as const])));
    return { problems: appProblems(payload, build, artifact, manifest, release[build.target]), payload };
  },
  nsis: (file, bytes, build, _artifact, manifest) => {
    const pe = peOf(bytes);
    const payload = unpack(extractor, file, { include: [], root: () => undefined, skip: "$PLUGINSDIR", sizes: false }, expanded);
    return {
      problems: [
        ...(pe.machine === "pe/x86" ? [] : [`the setup is ${pe.machine}, and the NSIS setup must be pe/x86.`]),
        ...compare("ProductVersion", pe.strings.get("ProductVersion"), manifest.version),
        ...compare("ProductName", pe.strings.get("ProductName"), build.identity),
        ...(pe.authenticode ? ["the setup carries an Authenticode signature that the manifest does not record."] : []),
        ...payloadProblems(payload, layoutOf("ownmcp-new/", "ownmcp-desktop", ".exe", "pe/x86_64"), build, release[build.target]),
      ],
    };
  },
  deb: (_file, bytes, build, _artifact, manifest) => {
    const members = unar(bytes);
    if (latin1(members.get("debian-binary") ?? new Uint8Array()) !== "2.0\n") return { problems: ["the package holds no debian-binary 2.0."] };
    const control = fileOf(untar(gunzip(members.get("control.tar.gz") ?? new Uint8Array())), "control");
    if (control === undefined) return { problems: ["the package holds no control file."] };
    const fields = controlFields(Buffer.from(control.bytes).toString("utf8"));
    const payload = untar(gunzip(members.get("data.tar.gz") ?? new Uint8Array()));
    return {
      problems: [
        ...compare("Package", fields.get("package"), build.identity),
        ...compare("Version", fields.get("version"), manifest.version),
        ...compare("Architecture", fields.get("architecture"), "amd64"),
        ...payloadProblems(payload, layoutOf("usr/bin/", "ownmcp-desktop", "", "elf/x86_64"), build, release[build.target]),
      ],
    };
  },
});

type Identity = ReadonlyMap<string, string>;

const describe = (entry: Entry) =>
  entry.type === "file"
    ? `a file with SHA-256 ${sha256(entry.bytes)} and the mode ${octalMode(entry.mode)}`
    : entry.type === "directory"
      ? `a directory with the mode ${octalMode(entry.mode)}`
      : `a link to ${JSON.stringify(entry.target)}`;

const identityOf = (payload: Payload): Identity => new Map([...payload].map(([member, entry]) => [member, describe(entry)]));

const identityProblems = (dmg: Artifact, dmgIdentity: Identity, app: Artifact, appIdentity: Identity) =>
  [...new Set([...dmgIdentity.keys(), ...appIdentity.keys()])].sort().flatMap((member) => {
    const [left, right] = [dmgIdentity.get(member), appIdentity.get(member)];
    if (left === right) return [];
    if (left === undefined) return [`${dmg.file}: ${member} is in ${app.file} and missing from the disk image.`];
    if (right === undefined) return [`${dmg.file}: ${member} is in the disk image and missing from ${app.file}.`];
    return [`${dmg.file}: ${member} is ${left} in the disk image and ${right} in ${app.file}.`];
  });

const duplicates = <T>(values: readonly T[]) => [...new Set(values.filter((value, index) => values.indexOf(value) !== index))];

const bridgeProblems = ({ target, bridges, binding }: Build): string[] => {
  if (binding._tag === "Absent") return bridges.length === 0 ? [] : [`The app for ${target} ships the bridges ${bridges.join(", ")}, and its binding is absent: ${binding.reason}`];
  const bound = binding.mappings.map(({ id }) => id);
  return [
    ...bridges.filter((id) => !bound.includes(id)).map((id) => `The app for ${target} ships the bridge ${id}, and its binding has no mapping of ${id}.`),
    ...bound.filter((id) => !bridges.includes(id)).map((id) => `The binding of ${target} has a mapping of ${id}, and the manifest does not name the bridge ${id}.`),
    ...bound.filter((id) => !isBridgeId(id)).map((id) => `The binding of ${target} has a mapping of ${id}, and release/registry/bridge-ids.ts does not reserve that id.`),
  ];
};

const manifestProblems = (manifest: Manifest, key: PublicKey | undefined): string[] => {
  const pairs = manifest.builds.flatMap((build) => build.artifacts.map((artifact) => ({ build, artifact })));
  const signatureFiles = pairs.flatMap(({ artifact }) => (artifact.signatures.detached._tag === "Minisign" ? [artifact.signatures.detached.file] : []));
  const problems = [
    ...(manifest.tag === `v${manifest.version}` ? [] : [`The tag ${manifest.tag} does not name the version ${manifest.version}.`]),
    ...duplicates(manifest.builds.map((build) => build.target)).map((target) => `The target ${target} appears in more than one build.`),
    ...duplicates(manifest.builds.map((build) => build.buildId)).map((id) => `The build ID ${id} names more than one build.`),
    ...manifest.builds.filter((build) => build.buildId === "development").map((build) => `The build ID of ${build.target} is the placeholder development.`),
    ...duplicates([...pairs.map(({ artifact }) => artifact.file), ...signatureFiles]).map((file) => `The file ${file} is named more than once.`),
    ...duplicates(pairs.map(({ artifact }) => artifact.url)).map((url) => `The URL ${url} is assigned to more than one artifact.`),
    ...manifest.builds.flatMap((build) => duplicates(build.artifacts.map((artifact) => artifact.kind)).map((kind) => `The target ${build.target} has more than one ${kind}.`)),
    ...manifest.builds.flatMap((build) => duplicates(build.inventory.map((item) => item.member)).map((member) => `The inventory of ${build.target} names ${member} more than once.`)),
    ...manifest.builds.flatMap((build) =>
      build.inventory
        .filter((item) => (build.target === "windows-x86_64") === (item.mode !== undefined))
        .map((item) => `The inventory of ${build.target} ${item.mode === undefined ? "needs a mode for" : "can hold no mode for"} ${item.member}.`),
    ),
  ];
  problems.push(...manifest.builds.flatMap(bridgeProblems));
  if (manifest.updaterKey._tag === "Minisign" && key?.keyId !== manifest.updaterKey.keyId) {
    problems.push(`The authorized key ID ${manifest.updaterKey.keyId} does not match its public key.`);
  }
  if (manifest.feed._tag === "Static" && manifest.updaterKey._tag === "Absent") problems.push("The feed has no authorized key.");
  for (const { build, artifact } of pairs) {
    const { native, notary, detached } = artifact.signatures;
    const darwin = artifact.kind === "dmg" || artifact.kind === "app";
    const fail = (text: string) => problems.push(`${artifact.file}: ${text}`);
    if (!(kindsOf[build.target] as readonly Kind[]).includes(artifact.kind)) fail(`the kind ${artifact.kind} does not belong to the target ${build.target}.`);
    if (native._tag === "DeveloperIdRecord" && !darwin) fail(`a ${artifact.kind} has no Developer ID record.`);
    if (notary._tag === "AcceptedRecord" && native._tag !== "DeveloperIdRecord") fail("a notarization record requires a Developer ID record.");
    if (detached._tag === "Minisign" && manifest.updaterKey._tag === "Minisign" && detached.keyId !== manifest.updaterKey.keyId) {
      fail(`the detached signature names the key ${detached.keyId}, and the authorized key is ${manifest.updaterKey.keyId}.`);
    }
    if (detached._tag === "Minisign" && manifest.updaterKey._tag === "Absent") fail("the detached signature has no authorized key.");
    if (manifest.feed._tag === "Static" && updaterKinds.has(artifact.kind) && detached._tag === "Absent") fail("the feed delivers it without a detached signature.");
  }
  return problems;
};

const Feed = Schema.Struct({
  version: Schema.String,
  notes: Schema.optionalKey(Schema.String),
  pub_date: Schema.optionalKey(Schema.String),
  platforms: Schema.Record(Schema.String, Schema.Struct({ signature: Schema.String, url: Schema.String })),
});

const decodeFeed = Schema.decodeUnknownResult(Schema.fromJsonString(Feed), { onExcessProperty: "error", errors: "all" });

const feedProblems = (manifest: Manifest, name: string, text: string, signatures: ReadonlyMap<string, string>): string[] => {
  const decoded = decodeFeed(text);
  if (Result.isFailure(decoded)) return [`${name}: ${decoded.failure.message}`];
  const feed = decoded.success;
  const problems = feed.version === manifest.version ? [] : [`${name}: the feed announces ${feed.version}, and the manifest releases ${manifest.version}.`];
  const expected = new Map<string, Artifact>(
    manifest.builds.flatMap((build) => build.artifacts.flatMap((artifact) => (updaterKinds.has(artifact.kind) ? [[`${build.target}-${artifact.kind}`, artifact] as const] : []))),
  );
  for (const [entryName, artifact] of expected) {
    const entry = feed.platforms[entryName];
    const detached = artifact.signatures.detached;
    const staged = detached._tag === "Minisign" ? signatures.get(detached.file) : undefined;
    if (entry === undefined) problems.push(`${name}: the feed lacks the entry ${entryName}.`);
    else if (entry.url !== artifact.url) problems.push(`${name}: ${entryName} points to ${entry.url}, and the manifest records ${artifact.url}.`);
    else if (staged !== undefined && entry.signature.trim() !== staged.trim()) problems.push(`${name}: ${entryName} carries another signature than ${artifact.file}.`);
  }
  for (const entryName of Object.keys(feed.platforms)) {
    if (!expected.has(entryName)) problems.push(`${name}: the entry ${entryName} delivers no artifact of this release.`);
  }
  return problems;
};

export const production: Tools = { extractor: sevenZip, required, expanded: limits.expanded };

export const verify = async (staging: string, manifestFile: string, tools: Tools = production): Promise<readonly string[]> => {
  const decoded = decodeManifest(await Bun.file(manifestFile).text());
  if (Result.isFailure(decoded)) return [`${manifestFile}: ${decoded.failure.message}`];
  const manifest = decoded.success;
  const key = manifest.updaterKey._tag === "Minisign" ? publicKeyOf(manifest.updaterKey.publicKey) : undefined;
  const problems = manifestProblems(manifest, key);
  const inspect = inspectors(tools);
  const staged = new Map((await readdir(staging, { withFileTypes: true })).map((entry) => [entry.name, entry.isFile()] as const));
  const read = async (name: string, length?: number) => {
    if (staged.get(name) !== true) {
      problems.push(`${name}: the file is missing from the staging directory.`);
      return undefined;
    }
    const size = (await stat(path.join(staging, name))).size;
    if (length !== undefined && size !== length) {
      problems.push(`${name}: ${size} bytes, and the manifest records ${length}.`);
      return undefined;
    }
    return new Uint8Array(await Bun.file(path.join(staging, name)).arrayBuffer());
  };
  const feedName = manifest.feed._tag === "Static" ? `${manifest.feed.channel}.json` : undefined;
  const named = new Set(feedName === undefined ? [] : [feedName]);
  const signatures = new Map<string, string>();
  for (const build of manifest.builds) {
    const identities = new Map<Kind, { readonly artifact: Artifact; readonly identity: Identity }>();
    for (const artifact of build.artifacts) {
      named.add(artifact.file);
      const detached = artifact.signatures.detached;
      if (detached._tag === "Minisign") named.add(detached.file);
      const bytes = await read(artifact.file, artifact.length);
      if (bytes === undefined) continue;
      const fail = (text: string) => problems.push(`${artifact.file}: ${text}`);
      const digest = sha256(bytes);
      if (digest !== artifact.sha256) fail(`SHA-256 ${digest}, and the manifest records ${artifact.sha256}.`);
      else {
        try {
          const inspection = inspect[artifact.kind](path.join(staging, artifact.file), bytes, build, artifact, manifest);
          for (const problem of inspection.problems) fail(problem);
          if (inspection.payload !== undefined) identities.set(artifact.kind, { artifact, identity: identityOf(inspection.payload) });
        } catch (error) {
          fail(`the ${artifact.kind} cannot be read: ${error instanceof Error ? error.message : String(error)}.`);
        }
      }
      if (detached._tag !== "Minisign" || key === undefined) continue;
      const signature = await read(detached.file);
      if (signature === undefined) continue;
      const text = Buffer.from(signature).toString("utf8");
      signatures.set(detached.file, text);
      const problem = minisignProblem(text, bytes, key);
      if (problem !== undefined) problems.push(`${detached.file}: the signature ${problem}.`);
    }
    const [dmg, app] = [identities.get("dmg"), identities.get("app")];
    if (dmg !== undefined && app !== undefined) problems.push(...identityProblems(dmg.artifact, dmg.identity, app.artifact, app.identity));
  }
  if (feedName !== undefined) {
    const feed = await read(feedName);
    if (feed !== undefined) problems.push(...feedProblems(manifest, feedName, Buffer.from(feed).toString("utf8"), signatures));
  }
  for (const [name, file] of staged) {
    if (!file || !named.has(name)) problems.push(`${name}: the manifest does not name this staged entry.`);
  }
  return problems;
};

if (import.meta.main) {
  const [staging, manifest, ...rest] = process.argv.slice(2);
  if (staging === undefined || manifest === undefined || rest.length > 0) {
    console.error("Usage: bun run release:verify <staging directory> <manifest>");
    process.exit(2);
  }
  const problems = await verify(staging, manifest);
  for (const problem of problems) console.error(problem);
  if (problems.length > 0) process.exit(1);
  console.log(`The staged files in ${staging} match ${manifest}.`);
}
