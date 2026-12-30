import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Result } from "effect";
import { decodeLock, npmRegistry } from "../apps/engine/src/bridge/lock.ts";
import { integrityOf, packageTar, packed } from "../apps/engine/test/bridge/archives.ts";
import type { KnownPlace } from "./bridge-imports.ts";
import { lockOf } from "./bridge-lock.ts";

const work = await mkdtemp(path.join(tmpdir(), "mapping-lock-"));
afterAll(() => rm(work, { recursive: true, force: true }));

const chat = JSON.parse(await readFile(path.join(import.meta.dir, "..", "fixtures", "chat", "capabilities.json"), "utf8")) as Readonly<Record<string, unknown>>;
const digestOf = (text: string) => createHash("sha256").update(text).digest("hex");

const plain = "export const bridge = 1;\n";
const computed = "export const load = (name) => import(name);\n";
const place = "has import() of a computed name, places: 1, at 1:31.";
const library = "node_modules/lib/index.mjs";
const known = (file: string): readonly KnownPlace[] => [{ file, sha256: digestOf(computed), kind: "import() of a computed name", places: 1 }];

type Release = {
  readonly id: "line" | "moodle";
  readonly code: string;
  readonly pinned?: string;
  readonly member?: string;
  readonly knownInCode?: readonly KnownPlace[];
  readonly library?: string;
  readonly knownInLibrary?: readonly KnownPlace[];
  readonly change?: Readonly<Record<string, unknown>>;
};

const locked = async ({ id, code, pinned = code, member = `mappings/${id}.mjs`, knownInCode, library: text, knownInLibrary, change = {} }: Release) => {
  const folder = await mkdtemp(path.join(work, "bridge-"));
  const [bridges, asked] = [path.join(folder, "bridges.json"), [] as string[]];
  await mkdir(path.join(folder, "code", "mappings"), { recursive: true });
  await writeFile(path.join(folder, "code", "mappings", `${id}.mjs`), code);
  await writeFile(path.join(folder, "capabilities.json"), JSON.stringify({ ...chat, ...(text === undefined ? {} : { library: { name: "lib", version: "1.0.0", source: npmRegistry } }) }));
  const archive = packed(packageTar("lib", "1.0.0", { "index.mjs": text ?? "" }));
  if (text !== undefined) {
    const packages = { "": { dependencies: { lib: "1.0.0" } }, "node_modules/lib": { version: "1.0.0", resolved: `${npmRegistry}/lib/-/lib-1.0.0.tgz`, integrity: integrityOf(archive) } };
    await mkdir(path.join(folder, "packages"));
    await writeFile(path.join(folder, "packages", "package.json"), JSON.stringify(packages[""]));
    await writeFile(path.join(folder, "packages", "package-lock.json"), JSON.stringify({ lockfileVersion: 3, requires: true, packages }));
  }
  const entry = {
    ...{ id, version: "1.0.0", repository: `ownmcp-integrations/${id}`, commit: "a".repeat(40), member, sha256: digestOf(pinned), capabilities: "capabilities.json" },
    code: { folder: "code", ...(knownInCode === undefined ? {} : { known: knownInCode }) },
    ...(text === undefined ? {} : { packages: "packages" }),
    ...(knownInLibrary === undefined ? {} : { known: knownInLibrary }),
    ...change,
  };
  await writeFile(bridges, JSON.stringify([entry]));
  const answer = await lockOf(bridges, async (address) => {
    asked.push(address);
    return archive;
  }).then(
    (lock) => Result.getOrThrow(decodeLock(lock)).mappings.map(({ id: bridge, placements }) => `${bridge} with ${placements.length} packages`),
    (error: Error) => error.message,
  );
  return { answer, asked: asked.length };
};

const refused = (id: string, part: "code" | "library", stop: string) => `The ${part} of ${id} is refused:\n${stop}`;

describe("the lock of a bridge with a library", () => {
  test("is not written for a computed import() in the code, until an entry of the code names it", async () => {
    const release = { id: "line", code: computed, library: plain } as const;
    expect([(await locked(release)).answer, (await locked({ ...release, knownInCode: known("mappings/line.mjs") })).answer]).toEqual([refused("line", "code", `mappings/line.mjs ${place}`), ["line with 1 packages"]]);
  });

  test("keeps the entries of the library and of the code apart", async () => {
    const release = { id: "line", code: computed, library: computed } as const;
    const answers = [
      await locked({ ...release, knownInLibrary: known(library) }),
      await locked({ ...release, knownInCode: known("mappings/line.mjs") }),
      await locked({ ...release, knownInLibrary: known(library), knownInCode: known("mappings/line.mjs") }),
    ].map(({ answer }) => answer);
    expect(answers).toEqual([refused("line", "code", `mappings/line.mjs ${place}`), refused("line", "library", `${library} ${place}`), ["line with 1 packages"]]);
  });

  test("is not written for code that imports the library by its name", async () => {
    expect((await locked({ id: "line", code: 'import "lib";\n', library: plain })).answer).toStartWith(refused("line", "code", "mappings/line.mjs:1 imports lib, which "));
  });
});

describe("the lock of a bridge without a library", () => {
  test("is written for plain code, without a request", async () => {
    expect(await locked({ id: "moodle", code: plain })).toEqual({ answer: ["moodle with 0 packages"], asked: 0 });
  });

  test("is not written for a computed import() in the code, until an entry of the code names it", async () => {
    const release = { id: "moodle", code: computed } as const;
    expect([await locked(release), await locked({ ...release, knownInCode: known("mappings/moodle.mjs") })]).toEqual([
      { answer: refused("moodle", "code", `mappings/moodle.mjs ${place}`), asked: 0 },
      { answer: ["moodle with 0 packages"], asked: 0 },
    ]);
  });
});

describe("the code in a bridges file", () => {
  test("has to be named, with or without a library", async () => {
    const answers = [await locked({ id: "moodle", code: plain, change: { code: undefined } }), await locked({ id: "line", code: plain, library: plain, change: { code: undefined } })].map(({ answer }) => answer);
    expect(answers).toEqual([expect.stringContaining('["code"]'), expect.stringContaining('["code"]')]);
  });

  test("has to hold the pinned mapping with the pinned bytes", async () => {
    const answers = [await locked({ id: "moodle", code: plain, pinned: computed }), await locked({ id: "moodle", code: plain, member: "mappings/other.mjs" })].map(({ answer }) => answer);
    expect(answers).toEqual([`The code of moodle has mappings/moodle.mjs with SHA-256 ${digestOf(plain)}, and its pin records ${digestOf(computed)}.`, "The code of moodle has no mappings/other.mjs."]);
  });
});
