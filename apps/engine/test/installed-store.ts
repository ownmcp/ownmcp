import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync } from "node:zlib";
import { Schema } from "effect";
import { registered } from "./chrome-registration.ts";
import { type Environment, onFinish, row, run, scratch, script, tracked, verdict, within } from "./harness.ts";
import { shown, type Target, targets } from "./installed-targets.ts";

const fixtures = path.join(import.meta.dir, "..", "..", "..", "packages", "sqlcipher", "test", "fixtures");
const plaintext = ["marker", "partial ", "kept", "dropped"];
const decoyNames = ["OWNMCP_TEST_ADDON", "OWNMCP_SQLCIPHER_ADDON", "OWNMCP_SQLCIPHER", "OWNMCP_ADDON", "OWNMCP_NATIVE_DIR", "SQLCIPHER_ADDON"];

const Loaded = Schema.Struct({
  name: Schema.Literal("carrier"),
  path: Schema.String,
  info: Schema.Struct({
    libVersion: Schema.Literal("3.54.1"),
    cipherVersion: Schema.Literal("4.21.0 community"),
    cipherProvider: Schema.Literal("libtomcrypt"),
    codec: Schema.Literal(true),
    fts5: Schema.Literal(true),
    memoryTempStore: Schema.Literal(true),
    initMutexed: Schema.Literal(true),
    nodeApiBuilt: Schema.Literal(8),
  }),
});

const Unavailable = Schema.Struct({ name: Schema.String, unavailable: Schema.Struct({ reason: Schema.Literal("Absent"), path: Schema.String }) });

const Recorded = Schema.Struct({ sha256: Schema.String });

const environment = (): Environment => ({
  ...Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => (value === undefined ? [] : [[key, value]]))),
  OWNMCP_PROBE: "1",
});

const onWorkspaceVolume = (): Environment => {
  const directory = process.env["RUNNER_TEMP"];
  return process.platform === "win32" && directory !== undefined ? { TEMP: directory, TMP: directory } : {};
};

const digestOf = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

const same = (left: string, right: string) =>
  process.platform === "win32" ? path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase() : path.resolve(left) === path.resolve(right);

const natives = (target: Target) =>
  target.tree
    .flatMap((entry) => (fs.statSync(entry, { throwIfNoEntry: false })?.isDirectory() ? fs.readdirSync(entry, { recursive: true, encoding: "utf8" }).map((name) => path.join(entry, name)) : [entry]))
    .filter((file) => file.endsWith(".node"));

const snapshot = (directory: string) => Object.fromEntries(fs.readdirSync(directory).toSorted().map((name) => [name, digestOf(path.join(directory, name))]));

const shmLockSlots = { from: 120, until: 128 };

const isBusy = (error: unknown) => error instanceof Error && "code" in error && error.code === "EBUSY";

const readAround = (file: string) => {
  try {
    return { bytes: fs.readFileSync(file), locked: [] };
  } catch (error) {
    if (!isBusy(error)) throw error;
  }
  const bytes = Buffer.alloc(fs.statSync(file).size);
  const locked: number[] = [];
  const handle = fs.openSync(file, "r");
  try {
    for (let offset = 0; offset < bytes.length; offset++) {
      try {
        fs.readSync(handle, bytes, offset, 1, offset);
      } catch (error) {
        if (!isBusy(error)) throw error;
        locked.push(offset);
      }
    }
  } finally {
    fs.closeSync(handle);
  }
  return { bytes, locked };
};

const leaked = (directory: string) =>
  fs.readdirSync(directory).flatMap((name) => {
    const { bytes, locked } = readAround(path.join(directory, name));
    const lockSlots = name.endsWith("-shm") && locked.every((offset) => offset >= shmLockSlots.from && offset < shmLockSlots.until);
    return [...plaintext.filter((text) => bytes.includes(text)).map((text) => `${name}: ${text}`), ...(locked.length === 0 || lockSlots ? [] : [`${name}: unread bytes ${JSON.stringify(locked)}`])];
  });

const liveFiles = { wal: ["store.db", "store.db-shm", "store.db-wal"], delete: { commit: ["store.db"], partial: ["store.db", "store.db-journal"] } } as const;

type Phase = "commit" | "partial";
type Journal = "wal" | "delete";

const firstLine = async (stream: ReadableStream<Uint8Array>) => {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of stream) {
    text += decoder.decode(chunk, { stream: true });
    const end = text.indexOf("\n");
    if (end >= 0) return text.slice(0, end);
  }
  return text;
};

const reportOf = (stdout: string): unknown => {
  const line = stdout.split(/\r?\n/).find((entry) => entry.startsWith("{"));
  return line === undefined ? undefined : JSON.parse(line);
};

const probe = async (target: Target, args: readonly string[], options: { readonly cwd?: string; readonly env?: Environment } = {}) => {
  const ran = await run([target.engine, "probe", ...args], { env: { ...environment(), ...options.env }, cwd: options.cwd ?? scratch("unrelated"), timeoutMs: 60_000 });
  return { ran, report: reportOf(ran.stdout) };
};

const loaded = (target: Target, args: readonly string[], options: { readonly cwd?: string; readonly env?: Environment } = {}) =>
  async () => {
    const { ran, report } = await probe(target, args, options);
    const decoded = Schema.decodeUnknownOption(Loaded)(report);
    const passed = ran.exitCode === 0 && decoded._tag === "Some" && same(decoded.value.path, target.addon);
    return verdict(passed, `${shown(ran)}, report ${JSON.stringify(report)}, member ${target.addon}`);
  };

const killedWriter = async (target: Target, file: string, journal: Journal, phase: Phase) => {
  const child = Bun.spawn([target.engine, "probe", "store", "write", file, journal, phase], { cwd: scratch("unrelated"), env: environment(), stdout: "pipe", stderr: "pipe" });
  tracked(child.pid);
  const line = await within(firstLine(child.stdout), 60_000, `The ${phase} writer's report`);
  const directory = path.dirname(file);
  const live = (() => {
    try {
      return { files: fs.readdirSync(directory).toSorted(), leaks: leaked(directory) };
    } finally {
      child.kill("SIGKILL");
    }
  })();
  await child.exited;
  const receipt = line.startsWith("{") ? JSON.parse(line) : line;
  return { receipt, live, cut: isDeepStrictEqual(receipt, { name: "writer", phase, tempStore: 2 }) };
};

const checked = (bodies: readonly string[]) => ({
  name: "check",
  bodies,
  checkpointed: [1],
  walonly: [2],
  partial: [],
  wrongKey: "KeyRejected",
  missingKey: "KeyMissing",
  absent: "StoreMissing",
  absentCreated: false,
  transactions: [...bodies, "outer kept", "inner kept"],
});

const fixtureRead = { name: "fixture", mode: "read", rows: [[1, "one"], [2, "two"]], hits: [[2]], cipher: "4.21.0 community" };

const unpacked = (directory: string, name: string) => {
  const file = path.join(directory, `${name}.db`);
  fs.writeFileSync(file, gunzipSync(fs.readFileSync(path.join(fixtures, `${name}.db.gz`))));
  return file;
};

const positive = async (target: Target, record: string, output: string | undefined) => {
  const { sha256 } = Schema.decodeUnknownSync(Recorded)(JSON.parse(fs.readFileSync(record, "utf8")));
  await row("native: the package installs exactly one addon, at the fixed member path, with the recorded digest", async () => {
    const found = natives(target);
    const digest = fs.existsSync(target.addon) ? digestOf(target.addon) : "absent";
    return verdict(found.length === 1 && same(found[0] ?? "", target.addon) && digest === sha256, `addons ${JSON.stringify(found)}, digest ${digest}, recorded ${sha256}`);
  });
  await row("native: the installed engine loads that member with SQLCipher 4.21.0, SQLite 3.54.1, FTS5 and libtomcrypt", loaded(target, ["carrier"]));
  const decoy = scratch("decoy");
  const planted = path.join(decoy, path.basename(target.addon));
  fs.writeFileSync(planted, "not a shared library");
  await row(
    "native: a decoy addon in the working directory, on PATH and in the environment leaves the loaded member unchanged",
    loaded(target, ["carrier"], { cwd: decoy, env: { ...Object.fromEntries(decoyNames.map((name) => [name, planted])), PATH: `${decoy}${path.delimiter}${process.env["PATH"] ?? ""}` } }),
  );
  for (const journal of ["wal", "delete"] as const) {
    const directory = scratch(`store-${journal}`);
    const file = path.join(directory, "store.db");
    const cuts = [
      { phase: "commit", label: "a kill after two committed batches keeps both, with their trigram hits, refusals and nested transactions", bodies: ["checkpointed marker", "walonly marker"] },
      { phase: "partial", label: "a kill inside an uncommitted batch keeps none of it", bodies: ["checkpointed marker", "walonly marker", "outer kept", "inner kept"] },
    ] as const;
    for (const { phase, label, bodies } of cuts) {
      const expectedFiles = journal === "wal" ? liveFiles.wal : liveFiles.delete[phase];
      let live: { readonly files: readonly string[]; readonly leaks: readonly string[] } | undefined;
      await row(`A4a ${journal}: ${label}, after a writer receipt at the cut with temp_store 2`, async () => {
        const writer = await killedWriter(target, file, journal, phase);
        live = writer.live;
        const { ran, report } = await probe(target, ["store", "check", file, journal]);
        const passed = writer.cut && ran.exitCode === 0 && isDeepStrictEqual(report, checked(bodies));
        return verdict(passed, `receipt ${JSON.stringify(writer.receipt)}, ${shown(ran)}, report ${JSON.stringify(report)}`);
      });
      await row(`A4a ${journal}: at the ${phase} cut the live files ${expectedFiles.join(", ")} exist and hold no plaintext`, async () =>
        verdict(live !== undefined && isDeepStrictEqual(live.files, expectedFiles) && live.leaks.length === 0, `live ${JSON.stringify(live)}`),
      );
    }
    await row(`A4a ${journal}: the closed store files hold no plaintext`, async () => {
      const found = leaked(directory);
      return verdict(found.length === 0, `files ${JSON.stringify(fs.readdirSync(directory))}, plaintext ${JSON.stringify(found)}`);
    });
  }
  const cross = scratch("cross-open");
  for (const name of ["signal", "sqlcipher4", "sqlite3mc"]) {
    await row(`cross-open: the installed engine reads the closed ${name} fixture with its rows and FTS hit`, async () => {
      const { ran, report } = await probe(target, ["store", "fixture", unpacked(cross, name), "read"]);
      return verdict(ran.exitCode === 0 && isDeepStrictEqual(report, fixtureRead), `${shown(ran)}, report ${JSON.stringify(report)}`);
    });
  }
  await row("cross-open: the installed engine writes a store for the Signal and multiple-ciphers controls", async () => {
    const file = path.join(cross, "ours.db");
    const { ran, report } = await probe(target, ["store", "fixture", file, "create"]);
    if (output !== undefined) {
      fs.mkdirSync(output, { recursive: true });
      fs.copyFileSync(file, path.join(output, "ours.db"));
    }
    return verdict(ran.exitCode === 0 && isDeepStrictEqual(report, { ...fixtureRead, mode: "create" }) && leaked(cross).length === 0, `${shown(ran)}, report ${JSON.stringify(report)}`);
  });
};

const failureLimits = { tests: 10, characters: 3_000 };

const failedTests = (output: string) => {
  const lines = output.split(/\r?\n/u);
  const failed = [...new Set(lines.filter((line) => line.startsWith("(fail) ")))].slice(0, failureLimits.tests);
  if (failed.length === 0) return output.trim().slice(-failureLimits.characters);
  return failed
    .map((line) => {
      const before = lines.slice(0, lines.indexOf(line));
      const from = before.findLastIndex((entry) => /^(?:\((?:pass|fail|skip|todo)\) |::(?:end)?group::)/u.test(entry));
      return `${line}\n${before.slice(from + 1).join("\n").trim().slice(0, failureLimits.characters)}`;
    })
    .join("\n");
};

const repository = path.join(import.meta.dir, "..", "..", "..");

const mirror = async (target: Target, record: string) => {
  const { sha256 } = Schema.decodeUnknownSync(Recorded)(JSON.parse(fs.readFileSync(record, "utf8")));
  await row("mirror: the packages/mirror suite passes on the installed member, with the recorded digest and the build output moved aside", async () => {
    const built = path.dirname(record);
    const aside = `${built}.aside`;
    fs.renameSync(built, aside);
    try {
      const ran = await run([process.execPath, "test", "--timeout", "60000", "packages/mirror"], { cwd: repository, env: { ...environment(), ...onWorkspaceVolume(), OWNMCP_TEST_ADDON: target.addon }, timeoutMs: 900_000 });
      const carriers = [...new Set(ran.stderr.split(/\r?\n/u).flatMap((line) => /^mirror carrier (.+)$/u.exec(line)?.[1] ?? []))];
      const digest = fs.existsSync(target.addon) ? digestOf(target.addon) : "absent";
      const summary = ran.stderr.trim().split(/\r?\n/u).slice(-4).join(" | ");
      const failures = ran.exitCode === 0 ? "" : `\n${failedTests(ran.stderr)}`;
      return verdict(ran.exitCode === 0 && carriers.length === 1 && same(carriers[0] ?? "", target.addon) && digest === sha256, `exit ${ran.exitCode}, carriers ${JSON.stringify(carriers)}, digest ${digest}, recorded ${sha256}, ${summary}${failures}`);
    } finally {
      fs.renameSync(aside, built);
    }
  });
};

const refused = async (target: Target, args: readonly string[]) => {
  const { ran, report } = await probe(target, args);
  const decoded = Schema.decodeUnknownOption(Unavailable)(report);
  return { passed: ran.exitCode !== 0 && decoded._tag === "Some" && same(decoded.value.unavailable.path, target.addon), observed: `${shown(ran)}, report ${JSON.stringify(report)}` };
};

const negative = async (target: Target) => {
  await row("negative: the package installs no addon", async () => {
    const found = natives(target);
    return verdict(found.length === 0 && !fs.existsSync(target.addon), `addons ${JSON.stringify(found)}, member present ${fs.existsSync(target.addon)}`);
  });
  if (process.platform !== "darwin")
    await row("negative: a package that names no extension registers nothing with Chrome", async () => {
      const found = await registered();
      return verdict(found.text === undefined && (process.platform !== "win32" || found.file === ""), JSON.stringify(found));
    });
  await row("negative: the engine reports the addon absent, typed, at the fixed member path", async () => {
    const { passed, observed } = await refused(target, ["carrier"]);
    return verdict(passed, observed);
  });
  const directory = scratch("keyed");
  const file = unpacked(directory, "sqlcipher4");
  const before = snapshot(directory);
  for (const [label, args] of [
    ["a store check", ["store", "check", file, "wal"]],
    ["a fixture read", ["store", "fixture", file, "read"]],
  ] as const) {
    await row(`negative: ${label} refuses typed, opens nothing and leaves the keyed store byte for byte`, async () => {
      const { passed, observed } = await refused(target, args);
      const after = snapshot(directory);
      return verdict(passed && isDeepStrictEqual(after, before), `${observed}, before ${JSON.stringify(before)}, after ${JSON.stringify(after)}`);
    });
  }
};

await script(async () => {
  if (process.env.CI !== "true") throw new Error("The harness installs and removes the native package, so it runs only on a disposable CI runner (CI=true).");
  const [mode, bundle = "apps/desktop/target/release/bundle", record, output] = process.argv.slice(2);
  if (mode !== "negative" && !((mode === "positive" || mode === "mirror") && record !== undefined)) throw new Error("usage: bun installed-store.ts positive <bundle> <build-record.json> [output] | mirror <bundle> <build-record.json> | negative <bundle>");
  const factory = targets[process.platform];
  if (factory === undefined) throw new Error(`No installed target exists for ${process.platform}.`);
  const target = await factory(path.resolve(bundle));
  onFinish(async () => {
    await target.remove();
  });
  const installed = await target.install();
  if (installed.exitCode !== 0) throw new Error(`The install failed: ${shown(installed)}`);
  if (mode === "negative") await negative(target);
  else if (mode === "mirror" && record !== undefined) await mirror(target, path.resolve(record));
  else if (record !== undefined) await positive(target, path.resolve(record), output === undefined ? undefined : path.resolve(output));
});
