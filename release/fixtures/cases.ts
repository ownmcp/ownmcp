import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { buildMarker } from "../targets.ts";
import { RecipeVersion } from "../../packages/format/registry.ts";
import { limits } from "../formats.ts";
import { verify } from "../verify.ts";
import { authorized, buildIds, darwinTree, directory, elfMachine, fakeExtractor, file, link, linuxTree, machoCpu, mappingCommit, minisignKey, peMachine, type Staging, stage, syntheticRequired, teamId, type Tree } from "./synthetic.ts";

type Expected = readonly (string | RegExp)[] | { readonly contains: string };
export type Case = {
  readonly name: string;
  readonly staging: () => Staging;
  readonly expected: (staging: Staging) => Expected;
  readonly manifest?: (staging: Staging) => string;
  readonly expanded?: number;
};

const dmg = "OwnMCP_0.1.0_aarch64.dmg";
const app = "OwnMCP.app.tar.gz";
const setup = "OwnMCP_0.1.0_x64-setup.exe";
const deb = "OwnMCP_0.1.0_amd64.deb";
const testOrigin = `chrome-extension://${"a".repeat(32)}/`;
const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const text = (value: string) => new Uint8Array(Buffer.from(value, "utf8"));
const macExecutables = ["Contents/MacOS/ownmcp-desktop", "Contents/MacOS/ownmcp", "Contents/MacOS/ownmcp-stdio", "Contents/MacOS/ownmcp-native-host", "Contents/MacOS/ownmcp-engine"];
const macCode = [...macExecutables, "Contents/Frameworks/libownmcp-icu.dylib", "Contents/Frameworks/ownmcp-sqlcipher.node"];
const bothMacContainers = (problem: (member: string) => string, members: readonly string[] = macExecutables) => [dmg, app].flatMap((file) => members.map((member) => `${file}: ${problem(member)}`));

const find = <T>(value: T | undefined, what: string): T => {
  if (value === undefined) throw new Error(`The staging has no ${what}.`);
  return value;
};

const artifactOf = (staging: Staging, file: string) =>
  find(
    staging.manifest.builds.flatMap((build) => build.artifacts).find((artifact) => artifact.file === file),
    file,
  );

const buildOf = (staging: Staging, target: string) =>
  find(
    staging.manifest.builds.find((build) => build.target === target),
    target,
  );

const boundOf = (staging: Staging, target: string) => {
  const binding = buildOf(staging, target).binding;
  if (binding._tag !== "Bound") throw new Error(`The ${target} build has no binding.`);
  return binding;
};

const entryOf = (staging: Staging, name: string) => find(staging.feed?.platforms[name], `feed entry ${name}`);

const signatureBox = (encoded: string) => Buffer.from(encoded, "base64").toString("utf8").split("\n");
const encodeBox = (lines: readonly string[]) => Buffer.from(lines.join("\n")).toString("base64");

const rerecord = (staging: Staging, file: string, bytes: Uint8Array, resign: boolean) => {
  const artifact = artifactOf(staging, file);
  staging.files.set(file, bytes);
  artifact.length = bytes.length;
  artifact.sha256 = sha256(bytes);
  if (!resign || artifact.signatures.detached._tag !== "Minisign") return staging;
  const signature = authorized.sign(bytes, file);
  staging.files.set(artifact.signatures.detached.file, text(signature));
  const build = staging.manifest.builds.find((entry) => entry.artifacts.includes(artifact));
  if (build !== undefined && staging.feed !== undefined) entryOf(staging, `${build.target}-${artifact.kind}`).signature = signature;
  return staging;
};

const replaceSignature = (staging: Staging, file: string, change: (lines: string[]) => void) => {
  const current = Buffer.from(find(staging.files.get(`${file}.sig`), `${file}.sig`)).toString("utf8");
  const lines = signatureBox(current);
  change(lines);
  const signature = encodeBox(lines);
  staging.files.set(`${file}.sig`, text(signature));
  entryOf(staging, "linux-x86_64-deb").signature = signature;
  return staging;
};

const changed = (staging: Staging, file: string, change: (bytes: Uint8Array) => void) => {
  const bytes = new Uint8Array(find(staging.files.get(file), file));
  change(bytes);
  return rerecord(staging, file, bytes, true);
};

const unsigned = () => stage({ signed: false });

const fileIn = (tree: Tree, name: string) => {
  const entry = tree.get(name);
  if (entry?.type !== "file") throw new Error(`The tree holds no file ${name}.`);
  return entry;
};

const withMode = (tree: Tree, name: string, mode: number) => tree.set(name, file(fileIn(tree, name).bytes, mode));

const inventoryOf = (staging: Staging, target: string) => buildOf(staging, target).inventory;

const withoutLinuxMember = (member: string) => {
  const staging = stage({ linux: (tree) => tree.delete(member) });
  const build = buildOf(staging, "linux-x86_64");
  const [first, ...rest] = build.inventory.filter((entry) => entry.member !== member);
  build.inventory = [find(first, "inventory item"), ...rest];
  return staging;
};

const addon = "usr/lib/ownmcp/ownmcp-sqlcipher.node";
const plugin = "usr/lib/ownmcp/gstreamer-1.0/libgsttauriasset.so";
const icon = "usr/share/icons/hicolor/32x32/apps/ownmcp-desktop.png";
const desktop = "usr/bin/ownmcp-desktop";
const stdio = "usr/bin/ownmcp-stdio";
const nativeHost = "usr/bin/ownmcp-native-host";
const repair = "Contents/Resources/repair.txt";
const setupGuide = "usr/lib/ownmcp/guides/local.txt";
const longer = text("a repair text longer than the listed one, which the extraction holds");

const resourceLoop = (bytes: Uint8Array) => {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pe = data.getUint32(0x3c, true);
  const optional = pe + 24;
  const directories = optional + (data.getUint16(optional, true) === 0x20b ? 112 : 96);
  const address = data.getUint32(directories + 16, true);
  const sections = optional + data.getUint16(pe + 20, true);
  for (let index = 0; index < data.getUint16(pe + 6, true); index++) {
    const section = sections + index * 40;
    const base = data.getUint32(section + 12, true);
    if (address < base || address >= base + data.getUint32(section + 8, true)) continue;
    const root = data.getUint32(section + 20, true) + address - base;
    const count = data.getUint16(root + 12, true) + data.getUint16(root + 14, true);
    for (let entry = 0; entry < count; entry++) {
      if (data.getUint32(root + 16 + entry * 8, true) === 16) data.setUint32(root + 20 + entry * 8, 0x80000000, true);
    }
  }
};

const sameLengthLock = (from: string, to: string) => {
  const lock = Buffer.from(fileIn(linuxTree(), "usr/lib/ownmcp/bridge.lock.json").bytes).toString("utf8");
  if (from.length !== to.length || !lock.includes(from)) throw new Error(`The lock fixture holds no ${from} of the same length as ${to}.`);
  return text(lock.replace(from, to));
};

const linuxLock = "usr/lib/ownmcp/bridge.lock.json";
type LockDraft = { mappings: { [name: string]: unknown }[]; [name: string]: unknown };

const withLinuxLock = (edit: (lock: LockDraft) => void) => {
  const lock = JSON.parse(Buffer.from(fileIn(linuxTree(), linuxLock).bytes).toString("utf8")) as LockDraft;
  edit(lock);
  const bytes = text(JSON.stringify(lock));
  const staging = stage({ linux: (tree) => tree.set(linuxLock, file(bytes)) });
  boundOf(staging, "linux-x86_64").lock.sha256 = sha256(bytes);
  return staging;
};

const lineMapping = { id: "line", version: RecipeVersion.make("1.0.0"), repository: "ownmcp-integrations/line", commit: mappingCommit };

const mappingRow = (id: string, version: string) => {
  const { sha256: digest } = boundOf(stage(), "linux-x86_64").mappings[0];
  return JSON.stringify([[id, version, "ownmcp-integrations/whatsapp", mappingCommit, "usr/lib/ownmcp/mappings/whatsapp.mjs", digest]]);
};

const refusedLock = (what: string, edit: (lock: LockDraft) => void, reason: RegExp): Case => ({
  name: `a bridge lock with ${what} fails`,
  staging: () => withLinuxLock(edit),
  expected: () => [new RegExp(`^${deb.replaceAll(".", "\\.")}: usr/lib/ownmcp/bridge\\.lock\\.json is no bridge lock: [^]*${reason.source}`, "u")],
});

const linuxMapping = "usr/lib/ownmcp/mappings/whatsapp.mjs";

const withoutBinding = (left: readonly string[], bridges: string[], reason: string, change: (tree: Tree) => void = () => undefined) => {
  const dropped = [linuxLock, linuxMapping].filter((member) => !left.includes(member));
  const staging = stage({
    linux: (tree) => {
      for (const member of dropped) tree.delete(member);
      change(tree);
    },
  });
  const build = buildOf(staging, "linux-x86_64");
  const [first, ...rest] = build.inventory.filter(({ member }) => !dropped.includes(member));
  build.inventory = [find(first, "inventory item"), ...rest];
  build.bridges = bridges;
  build.binding = { _tag: "Absent", reason };
  return staging;
};

const strayLine = (member: string) => `${deb}: ${member} belongs to a bridge, and the binding does not name it.`;

const bridgeCases: readonly Case[] = [
  {
    name: "an app that ships a bridge without a binding fails",
    staging: () => withoutBinding([], ["whatsapp"], "The lock was left out."),
    expected: () => ["The app for linux-x86_64 ships the bridges whatsapp, and its binding is absent: The lock was left out."],
  },
  {
    name: "an app without a bridge and without a binding passes",
    staging: () => withoutBinding([], [], "This app ships no bridge."),
    expected: () => [],
  },
  {
    name: "an app that carries a mapping and names no bridge fails",
    staging: () => withoutBinding([linuxMapping], [], "This app ships no bridge."),
    expected: () => [strayLine(linuxMapping)],
  },
  {
    name: "an app that carries a lock and a mapping and names no bridge fails",
    staging: () => withoutBinding([linuxLock, linuxMapping], [], "This app ships no bridge."),
    expected: () => [strayLine(linuxLock), strayLine(linuxMapping)],
  },
  {
    name: "an app that names no bridge and carries a link in place of the mappings fails",
    staging: () => withoutBinding([], [], "This app ships no bridge.", (tree) => tree.set("usr/lib/ownmcp/mappings", link("guides"))),
    expected: () => [strayLine("usr/lib/ownmcp/mappings")],
  },
  {
    name: "a binding with other names for its lock and its mapping fails",
    staging: () => {
      const names = new Map([
        [linuxLock, "usr/lib/ownmcp/bridges.json"],
        [linuxMapping, "usr/lib/ownmcp/whatsapp.mjs"],
      ]);
      const lock = Buffer.from(fileIn(linuxTree(), linuxLock).bytes).toString("utf8").replace("mappings/whatsapp.mjs", "whatsapp.mjs");
      const staging = stage({
        linux: (tree) => {
          const mapping = fileIn(tree, linuxMapping);
          for (const member of names.keys()) tree.delete(member);
          tree.set("usr/lib/ownmcp/bridges.json", file(text(lock)));
          tree.set("usr/lib/ownmcp/whatsapp.mjs", mapping);
        },
      });
      const bound = boundOf(staging, "linux-x86_64");
      bound.lock = { member: "usr/lib/ownmcp/bridges.json", sha256: sha256(text(lock)) };
      bound.mappings[0].member = "usr/lib/ownmcp/whatsapp.mjs";
      for (const item of inventoryOf(staging, "linux-x86_64")) item.member = names.get(item.member) ?? item.member;
      return staging;
    },
    expected: () => [`${deb}: usr/lib/ownmcp/bridges.json is the bridge lock of the binding, and its name has to be bridge.lock.json.`, `${deb}: usr/lib/ownmcp/whatsapp.mjs is a mapping of the binding, and it has to stand in the folder mappings.`],
  },
  {
    name: "a manifest that names a bridge without a mapping fails",
    staging: () => {
      const staging = stage();
      buildOf(staging, "linux-x86_64").bridges = ["whatsapp", "line"];
      return staging;
    },
    expected: () => ["The app for linux-x86_64 ships the bridge line, and its binding has no mapping of line."],
  },
  {
    name: "a mapping of a bridge that the manifest leaves out fails",
    staging: () => {
      const staging = withLinuxLock((lock) => lock.mappings.push({ ...lock.mappings[0], ...lineMapping }));
      const { mappings } = boundOf(staging, "linux-x86_64");
      mappings.push({ ...mappings[0], ...lineMapping });
      return staging;
    },
    expected: () => ["The binding of linux-x86_64 has a mapping of line, and the manifest does not name the bridge line."],
  },
  {
    name: "a bridge without a placement for the target of the app fails",
    staging: () => withLinuxLock((lock) => {
      for (const placement of lock.mappings[0]?.["placements"] as { targets: string[] }[]) placement.targets = ["windows-x86_64", "darwin-aarch64"];
    }),
    expected: () => [`${deb}: ${linuxLock} has no placement of the bridge whatsapp for linux-x86_64.`],
  },
  {
    name: "a mapping with an id that is not reserved fails",
    staging: () => {
      const staging = withLinuxLock((lock) => Object.assign(lock.mappings[0] ?? {}, { id: "telegram" }));
      boundOf(staging, "linux-x86_64").mappings[0].id = "telegram";
      buildOf(staging, "linux-x86_64").bridges = ["telegram"];
      return staging;
    },
    expected: () => ["The binding of linux-x86_64 has a mapping of telegram, and release/registry/bridge-ids.ts does not reserve that id."],
  },
  ...[
    { field: "id", id: "line", version: "1.0.0" },
    { field: "version", id: "whatsapp", version: "1.0.1" },
  ].map(
    ({ field, id, version }): Case => ({
      name: `a mapping with another ${field} than the manifest fails`,
      staging: () => withLinuxLock((lock) => Object.assign(lock.mappings[0] ?? {}, { id, version })),
      expected: () => [`${deb}: ${linuxLock} names the mappings ${mappingRow(id, version)}, and the binding records ${mappingRow("whatsapp", "1.0.0")}.`],
    }),
  ),
  refusedLock("a mapping without a version", (lock) => void delete lock.mappings[0]?.["version"], /\["version"\]/u),
  refusedLock("the version 1.2", (lock) => Object.assign(lock.mappings[0] ?? {}, { version: "1.2" }), /a version of three numbers/u),
  refusedLock("two mappings of one bridge", (lock) => lock.mappings.push({ ...lock.mappings[0] }), /each bridge id once/u),
  refusedLock("a field of another format", (lock) => void (lock["packages"] = []), /\["packages"\]/u),
];

export const cases: readonly Case[] = [
  { name: "a signed release with its feed verifies", staging: () => stage(), expected: () => [] },
  { name: "an unsigned candidate without a feed verifies", staging: unsigned, expected: () => [] },

  { name: "an unknown top-level property fails to decode", staging: () => stage(), manifest: ({ manifest }) => JSON.stringify({ ...manifest, notes: "extra" }), expected: () => [/manifest\.json: /u] },
  {
    name: "an unknown nested property fails to decode",
    staging: () => stage(),
    manifest: ({ manifest }) => JSON.stringify({ ...manifest, builds: manifest.builds.map((build) => ({ ...build, artifacts: build.artifacts.map((artifact) => ({ ...artifact, mirror: "x" })) })) }),
    expected: () => [/manifest\.json: /u],
  },
  { name: "another component fails to decode", staging: () => stage(), manifest: ({ manifest }) => JSON.stringify({ ...manifest, component: "cli" }), expected: () => [/manifest\.json: /u] },
  { name: "another manifest format fails to decode", staging: () => stage(), manifest: ({ manifest }) => JSON.stringify({ ...manifest, format: "ownmcp-release-manifest@2" }), expected: () => [/manifest\.json: /u] },
  {
    name: "a tag that names another version fails",
    staging: () => {
      const staging = stage();
      staging.manifest.tag = "v0.1.2";
      return staging;
    },
    expected: () => ["The tag v0.1.2 does not name the version 0.1.0."],
  },
  {
    name: "a staged file the manifest does not name fails",
    staging: () => {
      const staging = stage();
      staging.files.set("notes.txt", new Uint8Array([1]));
      return staging;
    },
    expected: () => ["notes.txt: the manifest does not name this staged entry."],
  },
  {
    name: "one URL for two artifacts fails",
    staging: () => {
      const staging = stage();
      const url = artifactOf(staging, setup).url;
      artifactOf(staging, deb).url = url;
      entryOf(staging, "linux-x86_64-deb").url = url;
      return staging;
    },
    expected: (staging) => [`The URL ${artifactOf(staging, setup).url} is assigned to more than one artifact.`],
  },

  {
    name: "a missing package fails",
    staging: () => {
      const staging = stage();
      staging.files.delete(deb);
      return staging;
    },
    expected: () => [`${deb}: the file is missing from the staging directory.`],
  },
  {
    name: "a feed without the entry of a released target fails",
    staging: () => {
      const staging = stage();
      delete staging.feed?.platforms["linux-x86_64-deb"];
      return staging;
    },
    expected: () => ["stable.json: the feed lacks the entry linux-x86_64-deb."],
  },

  {
    name: "a length that differs from the record fails",
    staging: () => {
      const staging = stage();
      artifactOf(staging, dmg).length += 1;
      return staging;
    },
    expected: (staging) => [`${dmg}: ${artifactOf(staging, dmg).length - 1} bytes, and the manifest records ${artifactOf(staging, dmg).length}.`],
  },
  {
    name: "swapped container digests fail on both containers",
    staging: () => {
      const staging = stage();
      const [disk, archive] = [artifactOf(staging, dmg), artifactOf(staging, app)];
      [disk.sha256, archive.sha256] = [archive.sha256, disk.sha256];
      return staging;
    },
    expected: (staging) => [
      `${dmg}: SHA-256 ${artifactOf(staging, app).sha256}, and the manifest records ${artifactOf(staging, dmg).sha256}.`,
      `${app}: SHA-256 ${artifactOf(staging, dmg).sha256}, and the manifest records ${artifactOf(staging, app).sha256}.`,
    ],
  },
  {
    name: "a recompressed package fails its recorded length",
    staging: () => {
      const staging = stage();
      staging.files.set(deb, find(stage({ debGzipLevel: 1 }).files.get(deb), deb));
      return staging;
    },
    expected: (staging) => [`${deb}: ${staging.files.get(deb)?.length} bytes, and the manifest records ${artifactOf(staging, deb).length}.`],
  },
  {
    name: "recompressed bytes recorded again without a new signature fail the signature",
    staging: () => rerecord(stage(), deb, find(stage({ debGzipLevel: 1 }).files.get(deb), deb), false),
    expected: () => [`${deb}.sig: the signature does not verify the staged bytes.`],
  },

  {
    name: "the placeholder build ID development fails",
    staging: () => stage({ buildIds: { "linux-x86_64": "development" } }),
    expected: () => ["The build ID of linux-x86_64 is the placeholder development."],
  },
  {
    name: "a build ID reused by another target fails",
    staging: () => stage({ buildIds: { "linux-x86_64": buildIds["windows-x86_64"] } }),
    expected: () => [`The build ID ${buildIds["windows-x86_64"]} names more than one build.`],
  },
  {
    name: "an engine with another build ID of its own target fails",
    staging: () => stage({ markers: { "linux-x86_64": buildMarker("linux-x86_64", "linux-x86_64.1002") } }),
    expected: () => [`${deb}: usr/bin/ownmcp-engine embeds ${buildMarker("linux-x86_64", "linux-x86_64.1002")}, and the manifest requires ${buildMarker("linux-x86_64", buildIds["linux-x86_64"])}.`],
  },
  {
    name: "an engine with the identity of another target fails",
    staging: () => stage({ markers: { "linux-x86_64": buildMarker("darwin-aarch64", buildIds["darwin-aarch64"]) } }),
    expected: () => [`${deb}: usr/bin/ownmcp-engine embeds ${buildMarker("darwin-aarch64", buildIds["darwin-aarch64"])}, and the manifest requires ${buildMarker("linux-x86_64", buildIds["linux-x86_64"])}.`],
  },
  {
    name: "a Windows engine with another build ID fails",
    staging: () => stage({ markers: { "windows-x86_64": buildMarker("windows-x86_64", "windows-x86_64.1002") } }),
    expected: () => [`${setup}: ownmcp-new/ownmcp-engine.exe embeds ${buildMarker("windows-x86_64", "windows-x86_64.1002")}, and the manifest requires ${buildMarker("windows-x86_64", buildIds["windows-x86_64"])}.`],
  },
  ...([
    ["darwin-aarch64", [dmg, app], "Contents/MacOS/ownmcp-engine"],
    ["windows-x86_64", [setup], "ownmcp-new/ownmcp-engine.exe"],
    ["linux-x86_64", [deb], "usr/bin/ownmcp-engine"],
  ] as const).map(([target, files, engine]) => ({
    name: `an engine for ${target} that answers the extension of the tests fails`,
    staging: () => stage({ companions: { [target]: `ownmcp-companion:${testOrigin}` } }),
    expected: () => files.map((file) => `${file}: ${engine} embeds ownmcp-companion:${testOrigin}, and the release requires ownmcp-companion:none.`),
  })),
  {
    name: "an engine without a mark of its browser extension fails",
    staging: () => stage({ companions: { "linux-x86_64": "no mark" } }),
    expected: () => [`${deb}: usr/bin/ownmcp-engine embeds no mark of its browser extension.`],
  },
  ...([
    ["windows-x86_64", setup, "ownmcp-new/dev.ownmcp.companion.json"],
    ["linux-x86_64", deb, "etc/opt/chrome/native-messaging-hosts/dev.ownmcp.companion.json"],
  ] as const).map(([target, file, member]) => ({
    name: `a package for ${target} that registers the extension of the tests fails`,
    staging: () => stage({ registrations: { [target]: JSON.stringify({ name: "dev.ownmcp.companion", allowed_origins: [testOrigin] }) } }),
    expected: () => ({ contains: `${file}: ${member} opens OwnMCP to ${testOrigin}, and the release requires none.` }),
  })),
  {
    name: "an app engine without a build identity fails in both macOS containers",
    staging: () => stage({ markers: { "darwin-aarch64": "no identity" } }),
    expected: () => [dmg, app].map((file) => `${file}: Contents/MacOS/ownmcp-engine embeds no build identity.`),
  },

  {
    name: "a packaged lock that differs from the binding fails in each bound payload",
    staging: () => stage({ lock: sameLengthLock('"size": 2961490', '"size": 2961491') }),
    expected: (staging) => {
      const changedLock = sha256(sameLengthLock('"size": 2961490', '"size": 2961491'));
      return [
        [dmg, "Contents/Resources/bridge.lock.json"],
        [app, "Contents/Resources/bridge.lock.json"],
        [setup, "ownmcp-new/bridge.lock.json"],
        [deb, "usr/lib/ownmcp/bridge.lock.json"],
      ].map(([file, member]) => `${file}: ${member} has SHA-256 ${changedLock}, and the binding records ${boundOf(staging, "linux-x86_64").lock.sha256}.`);
    },
  },
  ...bridgeCases,
  {
    name: "a binding with another mapping commit fails against the lock",
    staging: () => {
      const staging = stage();
      const [mapping] = boundOf(staging, "linux-x86_64").mappings;
      mapping.commit = "fedcba9876543210fedcba9876543210fedcba98";
      return staging;
    },
    expected: (staging) => {
      const [mapping] = boundOf(staging, "linux-x86_64").mappings;
      const row = (commitId: string) => JSON.stringify([["whatsapp", "1.0.0", "ownmcp-integrations/whatsapp", commitId, "usr/lib/ownmcp/mappings/whatsapp.mjs", mapping.sha256]]);
      return [`${deb}: usr/lib/ownmcp/bridge.lock.json names the mappings ${row(mappingCommit)}, and the binding records ${row(mapping.commit)}.`];
    },
  },
  {
    name: "a binding that names a mapping the payload lacks fails",
    staging: () => {
      const staging = stage();
      boundOf(staging, "linux-x86_64").mappings[0].member = "usr/lib/ownmcp/mappings/telegram.mjs";
      return staging;
    },
    expected: (staging) => {
      const [mapping] = boundOf(staging, "linux-x86_64").mappings;
      const row = (member: string) => JSON.stringify([["whatsapp", "1.0.0", "ownmcp-integrations/whatsapp", mappingCommit, member, mapping.sha256]]);
      return [
        strayLine(linuxMapping),
        `${deb}: usr/lib/ownmcp/mappings/telegram.mjs is missing from the payload.`,
        `${deb}: usr/lib/ownmcp/bridge.lock.json names the mappings ${row("usr/lib/ownmcp/mappings/whatsapp.mjs")}, and the binding records ${row(mapping.member)}.`,
      ];
    },
  },

  {
    name: "an engine that lost its execute bit fails",
    staging: () => stage({ linux: (tree) => withMode(tree, "usr/bin/ownmcp-engine", 0o644) }),
    expected: () => [`${deb}: usr/bin/ownmcp-engine has the mode 0644, and the release requires 0755.`, `${deb}: usr/bin/ownmcp-engine has the mode 0644, and the inventory requires 0755.`],
  },
  {
    name: "a lost execute bit that the inventory records fails the release",
    staging: () => {
      const staging = stage({ linux: (tree) => withMode(tree, "usr/bin/ownmcp-engine", 0o644) });
      const item = find(
        inventoryOf(staging, "linux-x86_64").find((entry) => entry.member === "usr/bin/ownmcp-engine"),
        "engine item",
      );
      item.mode = "0644";
      return staging;
    },
    expected: () => [`${deb}: usr/bin/ownmcp-engine has the mode 0644, and the release requires 0755.`],
  },
  {
    name: "a package without the native addon fails",
    staging: () => stage({ linux: (tree) => tree.delete(addon) }),
    expected: () => [`${deb}: ${addon} is missing from the payload.`],
  },
  {
    name: "a package and inventory without the native addon fail the release",
    staging: () => {
      const staging = stage({ linux: (tree) => tree.delete(addon) });
      const build = buildOf(staging, "linux-x86_64");
      const [first, ...rest] = build.inventory.filter((entry) => entry.member !== addon);
      build.inventory = [find(first, "inventory item"), ...rest];
      return staging;
    },
    expected: () => [`${deb}: ${addon} is missing from the payload.`],
  },
  {
    name: "a package and inventory without the desktop app fail the shell check and the release",
    staging: () => withoutLinuxMember(desktop),
    expected: () => [`${deb}: ${desktop} is missing from the payload.`, `${deb}: ${desktop} is missing from the payload.`],
  },
  {
    name: "a package and inventory without the stdio entry fail the executable check and the release",
    staging: () => withoutLinuxMember(stdio),
    expected: () => [`${deb}: ${stdio} is missing from the payload.`, `${deb}: ${stdio} is missing from the payload.`],
  },
  {
    name: "a package and inventory without the native host fail the executable check and the release",
    staging: () => withoutLinuxMember(nativeHost),
    expected: () => [`${deb}: ${nativeHost} is missing from the payload.`, `${deb}: ${nativeHost} is missing from the payload.`],
  },
  {
    name: "a package and inventory without the setup guide fail the release",
    staging: () => withoutLinuxMember(setupGuide),
    expected: () => [`${deb}: ${setupGuide} is missing from the payload.`],
  },
  {
    name: "a package and inventory without an icon fail the release",
    staging: () => {
      const staging = stage({ linux: (tree) => tree.delete(icon) });
      const build = buildOf(staging, "linux-x86_64");
      const [first, ...rest] = build.inventory.filter((entry) => entry.member !== icon);
      build.inventory = [find(first, "inventory item"), ...rest];
      return staging;
    },
    expected: () => [`${deb}: ${icon} is missing from the payload.`],
  },
  {
    name: "a GStreamer plugin with other bytes fails its pinned digest",
    staging: () => stage({ linux: (tree) => tree.set(plugin, file(text("another plugin"))) }),
    expected: (staging) => {
      const pinned = inventoryOf(staging, "linux-x86_64").find((item) => item.member === plugin)?.sha256;
      return [`${deb}: ${plugin} has SHA-256 ${sha256(text("another plugin"))}, and the release requires ${pinned}.`, `${deb}: ${plugin} has SHA-256 ${sha256(text("another plugin"))}, and the inventory requires ${pinned}.`];
    },
  },
  {
    name: "a GStreamer plugin that the inventory records with its other digest fails the release",
    staging: () => {
      const staging = stage({ linux: (tree) => tree.set(plugin, file(text("another plugin"))) });
      find(
        inventoryOf(staging, "linux-x86_64").find((item) => item.member === plugin),
        "plugin item",
      ).sha256 = sha256(text("another plugin"));
      return staging;
    },
    expected: () => {
      const pinned = syntheticRequired["linux-x86_64"].find((item) => item.member === plugin)?.sha256;
      return [`${deb}: ${plugin} has SHA-256 ${sha256(text("another plugin"))}, and the release requires ${pinned}.`];
    },
  },
  {
    name: "a payload file that the inventory does not list fails",
    staging: () => stage({ linux: (tree) => tree.set("usr/lib/ownmcp/helper", file(text("fetched helper"), 0o755)) }),
    expected: () => [`${deb}: usr/lib/ownmcp/helper is in the payload, and the inventory does not list it.`],
  },
  {
    name: "an app archive whose payload differs from the disk image fails",
    staging: () => stage({ archive: (tree) => tree.set(repair, file(text("another repair text"))) }),
    expected: () => {
      const before = sha256(fileIn(darwinTree(), repair).bytes);
      return [`${dmg}: ${repair} is a file with SHA-256 ${before} and the mode 0644 in the disk image and a file with SHA-256 ${sha256(text("another repair text"))} and the mode 0644 in ${app}.`];
    },
  },
  {
    name: "an app archive without a member of the disk image fails",
    staging: () => stage({ archive: (tree) => tree.delete(repair) }),
    expected: () => [`${app}: ${repair} is missing from the payload.`, `${dmg}: ${repair} is in the disk image and missing from ${app}.`],
  },
  {
    name: "an app archive whose link target differs from the disk image fails",
    staging: () => stage({ disk: (tree) => tree.set("Contents/Frameworks/Current", link("A")), archive: (tree) => tree.set("Contents/Frameworks/Current", link("B")) }),
    expected: () => [`${dmg}: Contents/Frameworks/Current is a link to "A" in the disk image and a link to "B" in ${app}.`],
  },
  {
    name: "an app archive without a link of the disk image fails",
    staging: () => stage({ disk: (tree) => tree.set("Contents/Frameworks/Current", link("A")), archive: (tree) => tree.delete("Contents/Frameworks/Current") }),
    expected: () => [`${dmg}: Contents/Frameworks/Current is in the disk image and missing from ${app}.`],
  },
  {
    name: "an app archive whose directory mode differs from the disk image fails",
    staging: () => stage({ archive: (tree) => tree.set("Contents/Resources", directory(0o700)) }),
    expected: () => [`${dmg}: Contents/Resources is a directory with the mode 0755 in the disk image and a directory with the mode 0700 in ${app}.`],
  },
  {
    name: "an unreadable disk image fails",
    staging: () => changed(unsigned(), dmg, (bytes) => bytes.fill(0x41, 0, bytes.length - 512)),
    expected: () => [`${dmg}: the dmg cannot be read: the test extractor finds no container in the file.`],
  },
  {
    name: "installer plugins that push the extracted setup over the expansion limit fail",
    expanded: 300_000,
    staging: () => stage({ setupWritten: (tree) => tree.set("$PLUGINSDIR/System.dll", file(new Uint8Array(350_000))) }),
    expected: () => [`${setup}: the nsis cannot be read: the container expands to more than 300000 bytes.`],
  },
  {
    name: "disk image names that differ only by case fail",
    staging: () => {
      const staging = stage({ disk: (tree) => tree.set("Contents/Resources/Repair.txt", file(text("second repair text"))) });
      inventoryOf(staging, "darwin-aarch64").push({ member: "Contents/Resources/Repair.txt", mode: "0644" });
      return staging;
    },
    expected: () => [`${dmg}: the dmg cannot be read: the container holds OwnMCP/OwnMCP.app/Contents/Resources/Repair.txt and OwnMCP/OwnMCP.app/${repair}, which differ only by case.`],
  },
  {
    name: "an extracted file whose size differs from the listing fails",
    staging: () => stage({ written: (tree) => tree.set(repair, file(longer)), archive: (tree) => tree.set(repair, file(longer)) }),
    expected: () => [`${dmg}: the dmg cannot be read: the extraction holds ${repair} with ${longer.length} bytes, and 7z lists ${fileIn(darwinTree(), repair).bytes.length}.`],
  },
  {
    name: "an extracted file that the listing does not name fails",
    staging: () => {
      const staging = stage({ written: (tree) => tree.set("Contents/Resources/extra.txt", file(text("extra"))), archive: (tree) => tree.set("Contents/Resources/extra.txt", file(text("extra"))) });
      inventoryOf(staging, "darwin-aarch64").push({ member: "Contents/Resources/extra.txt", mode: "0644" });
      return staging;
    },
    expected: () => [`${dmg}: the dmg cannot be read: the extraction holds Contents/Resources/extra.txt as a file, and 7z lists no such member.`],
  },

  {
    name: "a missing detached signature fails",
    staging: () => {
      const staging = stage();
      staging.files.delete(`${setup}.sig`);
      return staging;
    },
    expected: () => [`${setup}.sig: the file is missing from the staging directory.`],
  },
  {
    name: "a feed artifact recorded without a detached signature fails",
    staging: () => {
      const staging = stage();
      artifactOf(staging, deb).signatures.detached = { _tag: "Absent", reason: "Unsigned." };
      staging.files.delete(`${deb}.sig`);
      return staging;
    },
    expected: () => [`${deb}: the feed delivers it without a detached signature.`],
  },
  {
    name: "a feed entry whose signature differs from the staged one fails",
    staging: () => {
      const staging = stage();
      entryOf(staging, "windows-x86_64-nsis").signature = "";
      return staging;
    },
    expected: () => [`stable.json: windows-x86_64-nsis carries another signature than ${setup}.`],
  },
  {
    name: "signatures by another key fail",
    staging: () => stage({ signer: minisignKey(Buffer.from("0102030405060708", "hex")) }),
    expected: () => [app, setup, deb].map((file) => `${file}.sig: the signature names the key 0807060504030201, and the authorized key is ${authorized.keyId}.`),
  },
  {
    name: "an authorized signature relabelled with another key ID fails",
    staging: () =>
      replaceSignature(stage(), deb, (lines) => {
        const signature = Buffer.from(lines[1] ?? "", "base64");
        signature.set(Buffer.from("0102030405060708", "hex"), 2);
        lines[1] = signature.toString("base64");
      }),
    expected: () => [`${deb}.sig: the signature names the key 0807060504030201, and the authorized key is ${authorized.keyId}.`],
  },
  {
    name: "signatures by another key under the authorized key ID fail",
    staging: () => stage({ signer: minisignKey(Buffer.from(authorized.keyId, "hex").reverse()) }),
    expected: () => [app, setup, deb].map((file) => `${file}.sig: the signature does not verify the staged bytes.`),
  },
  {
    name: "a signature with an altered trusted comment fails",
    staging: () =>
      replaceSignature(stage(), deb, (lines) => {
        lines[2] = `${lines[2] ?? ""} version:0.1.1`;
      }),
    expected: () => [`${deb}.sig: the signature does not verify its trusted comment.`],
  },
  {
    name: "an authorized key ID that does not match its public key fails",
    staging: () => {
      const staging = stage();
      if (staging.manifest.updaterKey._tag === "Minisign") staging.manifest.updaterKey.publicKey = minisignKey(Buffer.from("0102030405060708", "hex")).publicKey;
      return staging;
    },
    expected: () => [
      `The authorized key ID ${authorized.keyId} does not match its public key.`,
      ...[app, setup, deb].map((file) => `${file}.sig: the signature names the key ${authorized.keyId}, and the authorized key is 0807060504030201.`),
    ],
  },
  {
    name: "binaries whose code directory names another team fail",
    staging: () => stage({ signing: { developer: true, team: "ZZZZZ99999" } }),
    expected: () => bothMacContainers((member) => `${member} names the team ZZZZZ99999 in its code directory, and the manifest records ${teamId}.`, macCode),
  },
  {
    name: "ad hoc signed binaries recorded with a Developer ID fail",
    staging: () => stage({ signing: { developer: false, team: teamId } }),
    expected: () => bothMacContainers((member) => `${member} holds no CMS code signature blob, and the manifest records the Developer ID team ${teamId}.`, macCode),
  },

  {
    name: "an absent CFBundleShortVersionString fails in both macOS containers",
    staging: () => stage({ plistVersion: null }),
    expected: () => [dmg, app].map((file) => `${file}: CFBundleShortVersionString is absent.`),
  },
  ...["ownmcq", "ownmcp"].map((executable) => ({
    name: `a CFBundleExecutable of ${executable} fails in both macOS containers`,
    staging: () => stage({ executable }),
    expected: () => [dmg, app].map((file) => `${file}: CFBundleExecutable is "${executable}", and the app must start Contents/MacOS/ownmcp-desktop.`),
  })),
  { name: "an absent NSIS ProductVersion fails", staging: () => stage({ setupVersion: null }), expected: () => [`${setup}: ProductVersion is absent.`] },
  {
    name: "a stale NSIS ProductVersion fails",
    staging: () => stage({ version: "0.1.1", setupVersion: "0.1.0" }),
    expected: () => ['OwnMCP_0.1.1_x64-setup.exe: ProductVersion is "0.1.0", and the manifest requires 0.1.1.'],
  },
  {
    name: "a 0.1.1 label around a 0.1.0 DEB fails",
    staging: () => stage({ version: "0.1.1", debVersion: "0.1.0" }),
    expected: () => ['OwnMCP_0.1.1_amd64.deb: Version is "0.1.0", and the manifest requires 0.1.1.'],
  },
  {
    name: "a DEB control file with a repeated field fails",
    staging: () => stage({ debControl: "Package: ownmcp\nVersion: 0.1.0\nArchitecture: amd64\nVersion: 0.1.0\n" }),
    expected: () => [`${deb}: the deb cannot be read: the control file holds the field Version twice.`],
  },
  {
    name: "a DEB control file that repeats a field in another case fails",
    staging: () => stage({ debControl: "Package: ownmcp\nVersion: 0.1.0\nArchitecture: amd64\nVERSION: 0.1.0\n" }),
    expected: () => [`${deb}: the deb cannot be read: the control file holds the field VERSION twice.`],
  },
  {
    name: "a feed that announces a stale version fails",
    staging: () => {
      const staging = stage();
      if (staging.feed !== undefined) staging.feed.version = "0.0.9";
      return staging;
    },
    expected: () => ["stable.json: the feed announces 0.0.9, and the manifest releases 0.1.0."],
  },

  { name: "a DEB for another architecture fails", staging: () => stage({ debArchitecture: "arm64" }), expected: () => [`${deb}: Architecture is "arm64", and the manifest requires amd64.`] },
  {
    name: "a feed entry that points to another target's artifact fails",
    staging: () => {
      const staging = stage();
      const [windows, linux] = [entryOf(staging, "windows-x86_64-nsis"), entryOf(staging, "linux-x86_64-deb")];
      [windows.url, linux.url] = [linux.url, windows.url];
      return staging;
    },
    expected: (staging) => [
      `stable.json: windows-x86_64-nsis points to ${artifactOf(staging, deb).url}, and the manifest records ${artifactOf(staging, setup).url}.`,
      `stable.json: linux-x86_64-deb points to ${artifactOf(staging, setup).url}, and the manifest records ${artifactOf(staging, deb).url}.`,
    ],
  },
  {
    name: "a feed entry for a target the release lacks fails",
    staging: () => {
      const staging = stage();
      if (staging.feed !== undefined) staging.feed.platforms["linux-aarch64-deb"] = { signature: "", url: "https://ownmcp.dev/releases/0.1.0/x.deb" };
      return staging;
    },
    expected: () => ["stable.json: the entry linux-aarch64-deb delivers no artifact of this release."],
  },
  {
    name: "an artifact kind under another target fails",
    staging: () => {
      const staging = stage();
      artifactOf(staging, deb).kind = "nsis";
      return staging;
    },
    expected: () => ({ contains: `${deb}: the kind nsis does not belong to the target linux-x86_64.` }),
  },
  { name: "an AMD64 setup fails", staging: () => stage({ setupMachine: peMachine.x86_64 }), expected: () => [`${setup}: the setup is pe/x86_64, and the NSIS setup must be pe/x86.`] },
  {
    name: "an x86 engine in the Windows setup fails",
    staging: () => stage({ nsisEngineMachine: peMachine.x86 }),
    expected: () => [`${setup}: ownmcp-new/ownmcp-engine.exe is pe/x86, and the target windows-x86_64 requires pe/x86_64.`],
  },
  {
    name: "an x86 desktop app in the Windows setup fails",
    staging: () => stage({ nsisShellMachine: peMachine.x86 }),
    expected: () => [`${setup}: ownmcp-new/ownmcp-desktop.exe is pe/x86, and the target windows-x86_64 requires pe/x86_64.`],
  },
  {
    name: "an arm64 desktop app in the amd64 DEB fails",
    staging: () => stage({ debShellMachine: elfMachine.arm64 }),
    expected: () => [`${deb}: usr/bin/ownmcp-desktop is elf/arm64, and the target linux-x86_64 requires elf/x86_64.`],
  },
  {
    name: "an x86 command entry in the Windows setup fails",
    staging: () => stage({ nsisLauncherMachine: peMachine.x86 }),
    expected: () => [`${setup}: ownmcp-new/ownmcp.exe is pe/x86, and the target windows-x86_64 requires pe/x86_64.`],
  },
  {
    name: "an arm64 command entry in the amd64 DEB fails",
    staging: () => stage({ debLauncherMachine: elfMachine.arm64 }),
    expected: () => [`${deb}: usr/bin/ownmcp is elf/arm64, and the target linux-x86_64 requires elf/x86_64.`],
  },
  {
    name: "an arm64 engine in the amd64 DEB fails",
    staging: () => stage({ debEngineMachine: elfMachine.arm64 }),
    expected: () => [`${deb}: usr/bin/ownmcp-engine is elf/arm64, and the target linux-x86_64 requires elf/x86_64.`],
  },
  {
    name: "an x86_64 command entry in the arm64 app fails in both macOS containers",
    staging: () => stage({ launcherCpu: machoCpu.x86_64 }),
    expected: () => bothMacContainers((member) => `${member} is macho/x86_64, and the target darwin-aarch64 requires macho/arm64.`, ["Contents/MacOS/ownmcp"]),
  },
  {
    name: "a command entry whose code directory names another team fails in both macOS containers",
    staging: () => stage({ launcherSigning: { developer: true, team: "ZZZZZ99999" } }),
    expected: () => bothMacContainers((member) => `${member} names the team ZZZZZ99999 in its code directory, and the manifest records ${teamId}.`, ["Contents/MacOS/ownmcp"]),
  },
  {
    name: "an unsigned command entry beside ad hoc executables fails in both macOS containers",
    staging: () => stage({ signed: false, launcherSigning: "unsigned" }),
    expected: () => bothMacContainers((member) => `${member} holds no code signature, and an unsigned candidate requires an ad hoc signature.`, ["Contents/MacOS/ownmcp"]),
  },
  {
    name: "a Developer ID command entry beside ad hoc executables fails in both macOS containers",
    staging: () => stage({ signed: false, launcherSigning: { developer: true, team: teamId } }),
    expected: () => bothMacContainers((member) => `${member} holds a CMS code signature blob that the manifest does not record.`, ["Contents/MacOS/ownmcp"]),
  },
  {
    name: "an unsigned library beside ad hoc code fails in both macOS containers",
    staging: () => stage({ signed: false, frameworkSigning: "unsigned" }),
    expected: () => bothMacContainers((member) => `${member} holds no code signature, and an unsigned candidate requires an ad hoc signature.`, ["Contents/Frameworks/libownmcp-icu.dylib"]),
  },
  {
    name: "an ad hoc library that names a team fails in both macOS containers",
    staging: () => stage({ signed: false, frameworkSigning: { developer: false, team: "ZZZZZ99999", withTeam: true } }),
    expected: () =>
      bothMacContainers((member) => `${member} holds a code signature that is not plain ad hoc, and an unsigned candidate requires one without a team or CMS blob.`, ["Contents/Frameworks/libownmcp-icu.dylib"]),
  },
  {
    name: "a Developer ID library beside ad hoc code fails in both macOS containers",
    staging: () => stage({ signed: false, frameworkSigning: { developer: true, team: teamId } }),
    expected: () => bothMacContainers((member) => `${member} holds a CMS code signature blob that the manifest does not record.`, ["Contents/Frameworks/libownmcp-icu.dylib"]),
  },
  {
    name: "an x86_64 app for the arm64 target fails",
    staging: () => stage({ appCpu: machoCpu.x86_64 }),
    expected: () => bothMacContainers((member) => `${member} is macho/x86_64, and the target darwin-aarch64 requires macho/arm64.`),
  },

  {
    name: "a link that shadows a checked DEB member fails",
    staging: () => stage({ debLink: "./usr/bin/ownmcp-engine" }),
    expected: () => [`${deb}: the deb cannot be read: the archive holds usr/bin/ownmcp-engine twice.`],
  },
  {
    name: "an entry below a file of the DEB fails",
    staging: () => stage({ debLink: "./usr/bin/ownmcp/inner" }),
    expected: () => [`${deb}: the deb cannot be read: the archive holds usr/bin/ownmcp/inner below the file usr/bin/ownmcp.`],
  },
  {
    name: "a DEB path with an empty segment fails",
    staging: () => stage({ debLink: "./usr//bin/ownmcp" }),
    expected: () => [`${deb}: the deb cannot be read: the archive holds the path "./usr//bin/ownmcp".`],
  },
  {
    name: "a DEB with a member dpkg does not expect fails",
    staging: () => stage({ debExtraMember: true }),
    expected: () => [`${deb}: the deb cannot be read: the package members are debian-binary, control.tar.gz, data.tar.gz, _gpgbuilder, and a DEB holds debian-binary, control.tar.gz, data.tar.gz in this order.`],
  },
  {
    name: "a DEB whose ar header lacks its terminator fails",
    staging: () => changed(unsigned(), deb, (bytes) => bytes.set(text("x\n"), 8 + 58)),
    expected: () => [`${deb}: the deb cannot be read: an ar header is truncated or lacks its terminator.`],
  },
  {
    name: "a tar header that fails its checksum fails",
    staging: () => {
      const staging = unsigned();
      return rerecord(staging, app, Bun.gzipSync(Buffer.from(Bun.gunzipSync(new Uint8Array(find(staging.files.get(app), app)))).fill(0x31, 136, 137)), true);
    },
    expected: () => [`${app}: the app cannot be read: a tar header fails its checksum.`],
  },
  {
    name: "a tar archive with data after its end marker fails",
    staging: () => {
      const staging = unsigned();
      const archive = Bun.gunzipSync(new Uint8Array(find(staging.files.get(app), app)));
      return rerecord(staging, app, Bun.gzipSync(new Uint8Array(Buffer.concat([archive, Buffer.from("trailing")]))), true);
    },
    expected: () => [`${app}: the app cannot be read: the tar archive holds data after its end marker.`],
  },
  {
    name: "a Mach-O engine whose load commands run past the file fails",
    staging: () => stage({ machoCommandsSize: 0x7fffffff }),
    expected: () => [dmg, app].map((file) => `${file}: the ${file === dmg ? "dmg" : "app"} cannot be read: the Mach-O load commands run past the file.`),
  },
  {
    name: "a setup whose version resource loops fails",
    staging: () => changed(unsigned(), setup, resourceLoop),
    expected: () => [`${setup}: the nsis cannot be read: the resource directory loops or holds too many tables.`],
  },
];

export const run = async (entry: Case, directory: string) => {
  const staging = entry.staging();
  const files = path.join(directory, "staging");
  await rm(directory, { recursive: true, force: true });
  await mkdir(files, { recursive: true });
  for (const [name, bytes] of staging.files) await Bun.write(path.join(files, name), bytes);
  if (staging.feed !== undefined) await Bun.write(path.join(files, "stable.json"), JSON.stringify(staging.feed));
  await Bun.write(path.join(directory, "manifest.json"), entry.manifest?.(staging) ?? JSON.stringify(staging.manifest));
  return { staging, problems: await verify(files, path.join(directory, "manifest.json"), { extractor: fakeExtractor, required: syntheticRequired, expanded: entry.expanded ?? limits.expanded }) };
};

export const matches = (problems: readonly string[], expected: Expected) =>
  "contains" in expected
    ? problems.includes(expected.contains)
    : problems.length === expected.length && expected.every((wanted, index) => (typeof wanted === "string" ? problems[index] === wanted : wanted.test(problems[index] ?? "")));

if (import.meta.main) {
  const [name, directory] = process.argv.slice(2);
  const entry = cases.find((candidate) => candidate.name === name);
  if (entry === undefined || directory === undefined) {
    console.error("Usage: bun release/fixtures/cases.ts <case name> <directory>");
    process.exit(2);
  }
  const { staging, problems } = await run(entry, directory);
  console.log(JSON.stringify({ exit: problems.length === 0 ? 0 : 1, expected: matches(problems, entry.expected(staging)), problems }));
}
