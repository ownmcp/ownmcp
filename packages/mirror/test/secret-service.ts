import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Cause, Effect, Exit, Layer } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient } from "effect/sql";
import { Carrier } from "../carrier.ts";
import { credentialAttributes, type CredentialRef, Credentials, keyFor } from "../credential.ts";
import { layerLinux, type LinuxOptions, type Provider, type Settled } from "../credential-linux.ts";
import { protectedOpen } from "../gate.ts";
import { bodies, carrier, optionsOf, withStore, write } from "./support.ts";

const ref: CredentialRef = { purpose: "mirror", account: "cell", generation: "g1" };
const attributes = JSON.stringify(credentialAttributes(ref));
const login = "/org/freedesktop/secrets/collection/login";
const session = "/org/freedesktop/secrets/collection/session";
const harnessKey = new TextEncoder().encode("k".repeat(32));

const harness = String.raw`
import sys, json, gi
gi.require_version("Secret", "1")
from gi.repository import Secret
service = Secret.Service.get_sync(Secret.ServiceFlags.OPEN_SESSION | Secret.ServiceFlags.LOAD_COLLECTIONS, None)
def collection(path):
    return next(found for found in service.get_collections() if found.get_object_path() == path)
command = sys.argv[1]
if command == "store":
    size = int(sys.argv[3])
    Secret.Item.create_sync(collection(sys.argv[2]), None, json.loads(sys.argv[4]), "harness", Secret.Value.new("k" * size, size, "text/plain"), Secret.ItemCreateFlags.NONE, None)
elif command == "lock":
    service.lock_sync([collection(sys.argv[2])], None)
elif command == "delete":
    for item in service.search_sync(None, json.loads(sys.argv[2]), Secret.SearchFlags.ALL, None):
        item.delete_sync(None)
elif command == "count":
    print(len(service.search_sync(None, json.loads(sys.argv[2]), Secret.SearchFlags.ALL, None)))
elif command == "other":
    from gi.repository import Gio, GLib
    bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
    def call(interface, method, arguments, reply):
        return bus.call_sync("org.freedesktop.secrets", "/org/freedesktop/secrets", interface, method, arguments, GLib.VariantType(reply) if reply else None, 0, -1, None)
    plain = call("org.freedesktop.Secret.Service", "OpenSession", GLib.Variant("(sv)", ("plain", GLib.Variant("s", ""))), "(vo)").unpack()[1]
    path = call("org.gnome.keyring.InternalUnsupportedGuiltRiddenInterface", "CreateWithMasterPassword", GLib.Variant("(a{sv}(oayays))", ({"org.freedesktop.Secret.Collection.Label": GLib.Variant("s", "other")}, (plain, b"", b"other password", "text/plain"))), "(o)").unpack()[0]
    if len(sys.argv) > 2 and sys.argv[2] == "default":
        call("org.freedesktop.Secret.Service", "SetAlias", GLib.Variant("(so)", ("default", path)), None)
    print(path)
elif command == "default":
    found = Secret.Collection.for_alias_sync(service, "default", Secret.CollectionFlags.NONE, None)
    print(found.get_object_path() if found is not None else "none")
`;

const work = mkdtempSync(path.join(tmpdir(), "ownmcp-secret-service-"));
const harnessFile = path.join(work, "harness.py");
writeFileSync(harnessFile, harness);

const python = async (...args: string[]) => {
  const ran = Bun.spawnSync(["python3", harnessFile, ...args], { stderr: "pipe", stdout: "pipe" });
  if (ran.exitCode !== 0) throw new Error(`harness ${args[0]} failed: ${ran.stderr.toString().trim()}`);
  return ran.stdout.toString().trim();
};

const commands = {
  unlocked: ["gnome-keyring-daemon", "--unlock", "--components=secrets"],
  bare: ["gnome-keyring-daemon", "--start", "--components=secrets"],
  kwallet: ["kwalletd5"],
} as const;

const keyring = async (mode: keyof typeof commands) => {
  const daemon = Bun.spawn([...commands[mode]], {
    stdin: mode === "unlocked" ? new TextEncoder().encode("cell password") : "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  if (mode !== "kwallet") await daemon.exited;
  for (const end = Date.now() + 5_000; Date.now() < end; await Bun.sleep(50)) {
    const owner = Bun.spawnSync(["gdbus", "call", "--session", "--dest", "org.freedesktop.DBus", "--object-path", "/org/freedesktop/DBus", "--method", "org.freedesktop.DBus.NameHasOwner", "org.freedesktop.secrets"]);
    if (owner.stdout.toString().includes("true")) return;
  }
  throw new Error("the keyring never owned org.freedesktop.secrets");
};

const keyringPid = () => Number(Bun.spawnSync(["pgrep", "-n", "gnome-keyring-d"]).stdout.toString().trim());

const monitor = () => {
  const file = path.join(work, "monitor.log");
  const child = Bun.spawn(["dbus-monitor", "--session", "type='method_call'"], { stdout: Bun.file(file), stderr: "ignore" });
  return {
    ready: () => Bun.sleep(300),
    calls: async () => {
      await Bun.sleep(300);
      child.kill();
      const text = existsSync(file) ? readFileSync(file, "utf8") : "";
      return Object.fromEntries(["Unlock", "Prompt", "CreateCollection"].map((member) => [member, text.match(new RegExp(`member=${member}$`, "gmu"))?.length ?? 0]));
    },
  };
};

const counting = () => {
  const opens = { create: 0, openExisting: 0 };
  const layer = Layer.succeed(Carrier)({
    ...carrier,
    create: (file: string, key: Uint8Array) => ((opens.create += 1), carrier.create(file, key)),
    openExisting: (file: string, key: Uint8Array) => ((opens.openExisting += 1), carrier.openExisting(file, key)),
  });
  return { opens, layer };
};

const providers: Provider[] = [];

const gated = async <A, E>(file: string, generation: "fresh" | "retained", options: LinuxOptions, use: Effect.Effect<A, E, SqlClient.SqlClient>) => {
  const { opens, layer } = counting();
  const { key: _, ...store } = optionsOf(file, { generation });
  const exit = await Effect.runPromise(
    protectedOpen(store, keyFor(ref, generation), "linux", layer).pipe(
      Effect.flatMap((client) => Effect.provideService(use, SqlClient.SqlClient, client)),
      Effect.exit,
      Effect.scoped,
      Effect.provide(Layer.merge(Reactivity.layer, layerLinux({ provider: (provider) => void providers.push(provider), ...options }))),
    ),
  );
  return { exit, opens, failure: Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined };
};

const lookup = (options: LinuxOptions) => Effect.runPromise(Effect.flatMap(Credentials, (credentials) => credentials.lookup(ref)).pipe(Effect.provide(layerLinux(options))));

const remove = () => Effect.runPromise(Effect.flatMap(Credentials, (credentials) => credentials.remove(ref)).pipe(Effect.provide(layerLinux({}))));

const digest = (file: string) => (existsSync(file) ? createHash("sha256").update(readFileSync(file)).digest("hex") : "absent");
const files = (directory: string) => readdirSync(directory).toSorted();

const seededStore = async (directory: string) => {
  const file = path.join(directory, "store.db");
  await withStore(optionsOf(file, { generation: "fresh", key: harnessKey }), write("seeded marker"));
  return file;
};

type Verdict = { readonly pass: boolean; readonly observed: unknown };

const described = (failure: unknown) => (failure instanceof Error ? `${failure.name} ${"cause" in failure ? String(failure.cause) : ""}${"reason" in failure ? String(failure.reason) : ""}`.trim() : String(failure));

const refusal = async (directory: string, file: string, generation: "fresh" | "retained", options: LinuxOptions, cause: string | readonly string[]) => {
  const before = digest(file);
  const outcome = await gated(file, generation, options, bodies);
  const causes = typeof cause === "string" ? [cause] : cause;
  const failure = outcome.failure;
  const matched = failure !== null && typeof failure === "object" && "_tag" in failure && (failure._tag === "StoreRefused" ? causes.includes("KeyMissing") && "reason" in failure && failure.reason === "KeyMissing" : failure._tag === "StoreLocked" && "cause" in failure && typeof failure.cause === "string" && causes.includes(failure.cause));
  const pass = matched && outcome.opens.create === 0 && outcome.opens.openExisting === 0 && digest(file) === before;
  return { pass, observed: { failure: described(failure), opens: outcome.opens, files: files(directory), unchanged: digest(file) === before } };
};

const opensMarker = async (file: string, options: LinuxOptions = {}) => {
  const outcome = await gated(file, "retained", options, bodies);
  return { pass: Exit.isSuccess(outcome.exit) && JSON.stringify(outcome.exit.value) === JSON.stringify(["seeded marker"]), observed: { exit: Exit.isSuccess(outcome.exit) ? outcome.exit.value : described(outcome.failure), opens: outcome.opens } };
};

const cells: Readonly<Record<string, (directory: string) => Promise<Verdict>>> = {
  "1479 no owner and no activation entry": async (directory) => refusal(directory, path.join(directory, "store.db"), "fresh", {}, "ServiceAbsent"),
  "1479 fresh generation needing creation in a locked default collection": async (directory) => {
    await keyring("unlocked");
    await python("lock", login);
    return refusal(directory, path.join(directory, "store.db"), "fresh", {}, "DefaultLocked");
  },
  "1479 unlocked control opens the mirror": async (directory) => {
    await keyring("unlocked");
    const file = path.join(directory, "store.db");
    const created = await gated(file, "fresh", {}, write("seeded marker"));
    const reopened = await gated(file, "retained", {}, bodies);
    return { pass: Exit.isSuccess(created.exit) && Exit.isSuccess(reopened.exit) && JSON.stringify(reopened.exit.value) === JSON.stringify(["seeded marker"]), observed: { created: created.failure === undefined ? "ok" : described(created.failure), reopened: Exit.isSuccess(reopened.exit) ? reopened.exit.value : described(reopened.failure) } };
  },
  "1480 locked default with a readable item in another collection reads that item": async (directory) => {
    await keyring("unlocked");
    await python("store", session, "32", attributes);
    await python("lock", login);
    return opensMarker(await seededStore(directory));
  },
  "1480 no default collection with a readable existing item reads that item": async (directory) => {
    await keyring("bare");
    const alias = await python("default");
    await python("store", session, "32", attributes);
    const verdict = await opensMarker(await seededStore(directory));
    return { pass: verdict.pass && alias === "none", observed: { alias, ...verdict.observed } };
  },
  "1480 a locked match with an unlocked default reads locked": async (directory) => {
    await keyring("unlocked");
    const other = await python("other");
    await python("store", other, "32", attributes);
    await python("lock", other);
    return refusal(directory, await seededStore(directory), "retained", {}, "ItemLocked");
  },
  "1480 a duplicate reads locked": async (directory) => {
    await keyring("unlocked");
    await python("store", session, "32", attributes);
    await python("store", login, "32", attributes);
    return refusal(directory, await seededStore(directory), "retained", {}, "Duplicate");
  },
  "1480 a relock during a read reads locked": async (directory) => {
    await keyring("unlocked");
    await python("store", login, "32", attributes);
    return refusal(directory, await seededStore(directory), "retained", { pause: { afterSearch: Effect.promise(() => python("lock", login)) } }, "ItemLocked");
  },
  "1480 a relock during a creation reads locked": async (directory) => {
    await keyring("unlocked");
    const other = await python("other", "default");
    return refusal(directory, path.join(directory, "store.db"), "fresh", { pause: { beforeCreate: Effect.promise(() => python("lock", other)) } }, "DefaultLocked");
  },
  "1480 a malformed secret reads locked": async (directory) => {
    await keyring("unlocked");
    await python("store", login, "31", attributes);
    return refusal(directory, await seededStore(directory), "retained", {}, "Malformed");
  },
  "1480 a change of the owner reads locked": async (directory) => {
    await keyring("unlocked");
    await python("store", login, "32", attributes);
    const replace = Effect.promise(async () => {
      Bun.spawnSync(["gnome-keyring-daemon", "--replace", "--components=secrets"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      await Bun.sleep(500);
    });
    return refusal(directory, await seededStore(directory), "retained", { pause: { afterSearch: replace } }, ["OwnerChanged"]);
  },
  "lock: creation without a private runtime directory reads locked": async (directory) => {
    await keyring("unlocked");
    const shared = path.join(work, "shared-runtime");
    mkdirSync(shared, { mode: 0o755 });
    chmodSync(shared, 0o755);
    process.env["XDG_RUNTIME_DIR"] = shared;
    const verdict = await refusal(directory, path.join(directory, "store.db"), "fresh", {}, "Indeterminate");
    const items = await python("count", attributes);
    return { pass: verdict.pass && items === "0", observed: { ...verdict.observed, items } };
  },
  "1480 a lost reply recovers the winner with no replacement": async (directory) => {
    await keyring("unlocked");
    const file = path.join(directory, "store.db");
    const created = await gated(file, "fresh", { dropCreateReply: true }, write("seeded marker"));
    const items = await python("count", attributes);
    const reopened = await opensMarker(file);
    return { pass: Exit.isSuccess(created.exit) && items === "1" && reopened.pass, observed: { created: created.failure === undefined ? "ok" : described(created.failure), items, reopened: reopened.observed } };
  },
  "1479 remove deletes the key, a second removal reads missing, and a locked item stays": async () => {
    await keyring("unlocked");
    await python("store", login, "32", attributes);
    const removed = await remove();
    const left = await python("count", attributes);
    const after = await lookup({});
    const again = await remove();
    await python("store", login, "32", attributes);
    await python("lock", login);
    const locked = await remove();
    const kept = await python("count", attributes);
    const observed = { removed, left, after: after._tag, again, locked, kept };
    return { pass: JSON.stringify(observed) === JSON.stringify({ removed: { _tag: "Removed" }, left: "0", after: "Missing", again: { _tag: "Missing" }, locked: { _tag: "Unavailable", cause: "ItemLocked" }, kept: "1" }), observed };
  },
  "1480 a removed expected item reads key-missing": async (directory) => {
    await keyring("unlocked");
    await python("store", login, "32", attributes);
    const file = await seededStore(directory);
    await python("delete", attributes);
    return refusal(directory, file, "retained", {}, "KeyMissing");
  },
  "1480 KDE: a miss is indeterminate, and a first key reads FirstKeyUnqualified": async (directory) => {
    await keyring("kwallet");
    const file = await seededStore(directory);
    const retained = await refusal(directory, file, "retained", {}, "Indeterminate");
    const fresh = await refusal(directory, path.join(directory, "fresh.db"), "fresh", {}, "Indeterminate");
    const created = await Effect.runPromise(Effect.flatMap(Credentials, (credentials) => credentials.create(ref, harnessKey)).pipe(Effect.provide(layerLinux({}))));
    const pass = retained.pass && fresh.pass && created._tag === "Unavailable" && created.cause === "FirstKeyUnqualified" && providers[0]?.backend === "kwalletd5";
    return { pass, observed: { retained: retained.observed, fresh: fresh.observed, created } };
  },
  "bound: a stopped keyring daemon during a lookup reads locked Indeterminate within the bound": async () => {
    await keyring("unlocked");
    await python("store", login, "32", attributes);
    const pid = keyringPid();
    let settled: Settled | undefined;
    const bound = 2_000;
    const started = performance.now();
    const result = await lookup({ bound: `${bound} millis`, pause: { afterSearch: Effect.sync(() => process.kill(pid, "SIGSTOP")) }, settled: (value) => void (settled = value) });
    const elapsed = Math.round(performance.now() - started);
    await Bun.sleep(1_000);
    const whileStopped = settled;
    process.kill(pid, "SIGCONT");
    const after = await lookup({});
    const pass = result._tag === "Unavailable" && result.cause === "Indeterminate" && elapsed <= bound + 300 && whileStopped !== undefined && (whileStopped.afterCancelMs ?? Infinity) <= 1_000 && after._tag === "Found";
    return { pass, observed: { result, elapsed, whileStopped, after: after._tag } };
  },
};

const cell = async (name: string) => {
  const directory = path.join(work, "store");
  mkdirSync(directory, { recursive: true });
  const watch = monitor();
  await watch.ready();
  const verdict = await cells[name]?.(directory).catch((error: unknown): Verdict => ({ pass: false, observed: String(error) }));
  const calls = await watch.calls();
  const prompts = Bun.spawnSync(["pgrep", "-c", "gcr-prompter"]).stdout.toString().trim();
  const quiet = Object.values(calls).every((count) => count === 0) && (prompts === "0" || prompts === "");
  process.stdout.write(`${JSON.stringify({ name, pass: (verdict?.pass ?? false) && quiet, observed: verdict?.observed, calls, prompters: prompts, providers: providers.slice(0, 1) })}\n`);
  process.exit(0);
};

const driver = async () => {
  const noActivation = path.join(work, "session-without-services.conf");
  writeFileSync(
    noActivation,
    `<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN" "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig><type>session</type><listen>unix:tmpdir=${work}</listen><policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/></policy></busconfig>`,
  );
  const versions = Bun.spawnSync(["dpkg-query", "-W", "libsecret-1-0", "gnome-keyring", "dbus", "xvfb", "xauth", "libglib2.0-0t64"]).stdout.toString().trim().split("\n");
  console.log(`versions: ${JSON.stringify(versions)}`);
  const only = Bun.argv[2];
  const results = [];
  for (const name of Object.keys(cells).filter((name) => only === undefined || name.startsWith(only))) {
    const home = mkdtempSync(path.join(tmpdir(), "ownmcp-cell-home-"));
    const runtime = mkdtempSync(path.join(tmpdir(), "ownmcp-cell-run-"));
    const config = name.startsWith("1479 no owner") ? [`--config-file=${noActivation}`] : [];
    const ran = Bun.spawnSync(["timeout", "120", "dbus-run-session", ...config, "--", "xvfb-run", "-a", process.execPath, import.meta.path, "--cell", name], {
      env: { ...process.env, HOME: home, XDG_RUNTIME_DIR: runtime, XDG_DATA_HOME: path.join(home, ".local", "share") },
      stdout: "pipe",
      stderr: "pipe",
    });
    const line = ran.stdout.toString().trim().split("\n").at(-1) ?? "";
    const parsed: { pass?: boolean } = line.startsWith("{") ? JSON.parse(line) : { pass: false };
    results.push(parsed.pass === true);
    console.log(`${parsed.pass === true ? "PASS" : "FAIL"} ${name}: ${line.startsWith("{") ? line : `exit ${ran.exitCode} ${ran.stderr.toString().trim().slice(-600)}`}`);
  }
  console.log(`cells: ${results.length}, pass: ${results.filter(Boolean).length}, fail: ${results.filter((pass) => !pass).length}`);
  process.exit(results.every(Boolean) ? 0 : 1);
};

if (Bun.argv[2] === "--cell") await cell(Bun.argv[3] ?? "");
else await driver();
