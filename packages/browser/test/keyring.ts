import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Cause, Effect, Exit } from "effect";
import { Credentials } from "../../mirror/credential.ts";
import { layerLinux } from "../../mirror/credential-linux.ts";
import { handlesAt, makeLog, openFence, runLifetime, vaultCredentials, vaultOf } from "../../mirror/test/lifetime-support.ts";
import { locate } from "../locator.ts";
import { legacyLayout } from "../profile.ts";
import { generation } from "../supervisor.ts";
import { holders, services } from "./support.ts";

type State = "unlocked" | "locked" | "missing" | "absent";

const work = mkdtempSync(path.join(tmpdir(), "ownmcp-keyring-"));
const dataHome = path.join(work, "data");
const keyrings = path.join(dataHome, "keyrings");
const loginTemplate = path.join(work, "login-template");
const parked = path.join(work, "parked");
const activation = "/usr/share/dbus-1/services";
const activated = ["org.freedesktop.secrets.service", "org.freedesktop.impl.portal.Secret.service", "org.gnome.keyring.service"];
const password = "keyring fixture";
const promptMembers = ["Unlock", "Prompt", "CreateCollection", "PerformPrompt"] as const;

let executable = "";
let shell: Bun.Subprocess | undefined;
let daemon: Bun.Subprocess | undefined;

const owned = (name: string) =>
  Bun.spawnSync(["dbus-send", "--session", "--print-reply", "--dest=org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus.NameHasOwner", `string:${name}`]).stdout.toString().includes("boolean true");

const until = async (holds: () => boolean, what: string) => {
  for (const end = Date.now() + 30_000; Date.now() < end; await Bun.sleep(100)) if (holds()) return;
  throw new Error(`${what} did not happen within 30 s`);
};

const sudo = (...args: string[]) => {
  const ran = Bun.spawnSync(["sudo", "-n", ...args], { stdout: "ignore", stderr: "pipe" });
  if (ran.exitCode !== 0) throw new Error(`sudo ${args.join(" ")}: ${ran.stderr.toString().trim()}`);
};

const reloadBus = () => Bun.spawnSync(["dbus-send", "--session", "--print-reply", "--dest=org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus.ReloadConfig"]);

const park = (away: boolean) => {
  for (const name of activated) {
    const [from, to] = away ? [path.join(activation, name), path.join(parked, name)] : [path.join(parked, name), path.join(activation, name)];
    if (existsSync(from)) sudo("mv", from, to);
  }
  reloadBus();
};

const stopDaemon = async () => {
  daemon?.kill("SIGKILL");
  await daemon?.exited;
  daemon = undefined;
  Bun.spawnSync(["pkill", "-x", "gcr-prompter"]);
  await until(() => !owned("org.freedesktop.secrets"), "the keyring daemon leaving the bus");
};

const startDaemon = async (unlock: boolean) => {
  daemon = Bun.spawn(["gnome-keyring-daemon", "--foreground", "--components=secrets", ...(unlock ? ["--unlock"] : [])], {
    env: { ...process.env, XDG_DATA_HOME: dataHome },
    stdin: unlock ? new TextEncoder().encode(password) : "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  await until(() => owned("org.freedesktop.secrets"), "the keyring daemon owning org.freedesktop.secrets");
};

const prepare = async (state: State) => {
  await stopDaemon();
  park(false);
  rmSync(keyrings, { recursive: true, force: true });
  mkdirSync(keyrings, { recursive: true });
  if (state === "unlocked" || state === "locked") {
    cpSync(loginTemplate, keyrings, { recursive: true });
    await startDaemon(state === "unlocked");
  }
  if (state === "missing") {
    writeFileSync(path.join(keyrings, "Default_keyring.keyring"), "[keyring]\ndisplay-name=Default keyring\nctime=0\nmtime=0\nlock-on-idle=false\nlock-after=false\n", { mode: 0o600 });
    writeFileSync(path.join(keyrings, "default"), "default\n");
    await startDaemon(false);
  }
  if (state === "absent") park(true);
};

const monitor = () => {
  const file = path.join(work, `monitor-${Date.now()}.log`);
  const child = Bun.spawn(["dbus-monitor", "--session", "type='method_call'"], { stdout: Bun.file(file), stderr: "ignore" });
  return {
    ready: () => Bun.sleep(300),
    calls: async () => {
      await Bun.sleep(300);
      child.kill();
      await child.exited;
      const text = existsSync(file) ? readFileSync(file, "utf8") : "";
      return Object.fromEntries(promptMembers.map((member) => [member, text.match(new RegExp(`member=${member}$`, "gmu"))?.length ?? 0]));
    },
  };
};

const page = () => {
  let visits = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => {
      visits += 1;
      return new Response('<script>document.cookie = "script=set; max-age=86400; path=/"</script>', { headers: { "content-type": "text/html", "set-cookie": "header=set; Max-Age=86400; Path=/" } });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/`, visits: () => visits, stop: () => server.stop(true) };
};

const cookiePrefixes = (profile: string) => {
  const file = path.join(profile, "Default", "Cookies");
  if (!existsSync(file)) return [];
  const database = new Database(file, { readonly: true });
  try {
    return database
      .query<{ readonly prefix: Uint8Array }, []>("SELECT substr(encrypted_value, 1, 3) AS prefix FROM cookies ORDER BY name")
      .all()
      .map((row) => new TextDecoder().decode(row.prefix));
  } finally {
    database.close();
  }
};

const linuxKeyring = Effect.runSync(Effect.provide(Effect.map(Credentials, (credentials) => credentials.keyring), layerLinux()));

const attempt = async (state: State) => {
  await prepare(state);
  const root = mkdtempSync(path.join(work, `${state}-`));
  const layout = legacyLayout(path.join(root, "browser-data"));
  const log = makeLog();
  const vault = vaultOf([["a", "g1"]]);
  const site = page();
  const watch = monitor();
  await watch.ready();
  try {
    const outcome = await runLifetime(
      log,
      vault,
      Effect.gen(function* () {
        const fence = yield* openFence(root, "fresh");
        return yield* Effect.scoped(
          Effect.flatMap(handlesAt(root, fence, [["a", "g1"]], log), (handles) =>
            Effect.gen(function* () {
              const started = yield* Effect.exit(
                Effect.scoped(
                  Effect.gen(function* () {
                    const opened = yield* generation({ executable, layout, admission: handles.admitBrowser("a") });
                    yield* opened.call("Target.createTarget", { url: site.url });
                    for (let waited = 0; site.visits() === 0 && waited < 150; waited++) yield* Effect.sleep("100 millis");
                    yield* Effect.sleep("2 seconds");
                    return site.visits();
                  }),
                ),
              );
              return { started, status: handles.status("a") };
            }),
          ),
        ).pipe(Effect.provideService(Credentials, Credentials.of({ ...vaultCredentials(vault), keyring: linuxKeyring })), Effect.provide(services));
      }),
    );
    const failure = Exit.isFailure(outcome.started) ? Cause.squash(outcome.started.cause) : undefined;
    return {
      started: Exit.isSuccess(outcome.started),
      cause: failure !== null && typeof failure === "object" && "cause" in failure ? failure.cause : undefined,
      status: outcome.status,
      visits: site.visits(),
      cookies: cookiePrefixes(layout.profile),
      chrome: await holders(layout),
      calls: await watch.calls(),
    };
  } finally {
    site.stop();
  }
};

const fixture = process.platform === "linux" && process.env["OWNMCP_KEYRING_FIXTURE"] === "1";

describe.skipIf(!fixture)("Chrome generations against the GNOME keyring", () => {
  beforeAll(async () => {
    executable = (await Effect.runPromise(locate)).executable;
    mkdirSync(parked, { recursive: true });
    const compositor = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== "WAYLAND_DISPLAY"));
    shell = Bun.spawn(["gnome-shell", "--headless", "--virtual-monitor", "1280x800", "--wayland"], { env: compositor, stdout: "ignore", stderr: "ignore" });
    await until(() => owned("org.gnome.Shell") && owned("org.gnome.keyring.SystemPrompter"), "GNOME Shell owning its prompter");
    const runtime = process.env["XDG_RUNTIME_DIR"] ?? "";
    const display = readdirSync(runtime).find((name) => /^wayland-\d+$/u.test(name));
    if (display === undefined) throw new Error(`GNOME Shell opened no Wayland socket in ${runtime}`);
    Object.assign(process.env, { WAYLAND_DISPLAY: display, XDG_SESSION_TYPE: "wayland", XDG_CURRENT_DESKTOP: "GNOME" });
    rmSync(keyrings, { recursive: true, force: true });
    mkdirSync(keyrings, { recursive: true });
    writeFileSync(path.join(keyrings, "default"), "login\n");
    await startDaemon(true);
    await stopDaemon();
    renameSync(keyrings, loginTemplate);
  }, 120_000);

  afterAll(async () => {
    await stopDaemon();
    park(false);
    shell?.kill();
    rmSync(work, { recursive: true, force: true });
  }, 60_000);

  test("an unlocked default keyring admits Chrome, which keeps its cookies encrypted with the keyring key and shows no prompt", async () => {
    const seen = await attempt("unlocked");
    expect(seen).toMatchObject({ started: true, status: "ready", chrome: [], calls: { PerformPrompt: 0 } });
    expect(seen.visits).toBeGreaterThan(0);
    expect(seen.cookies).toEqual(["v11", "v11"]);
  }, 120_000);

  const refusals = [
    ["locked", "a locked default keyring", "DefaultLocked"],
    ["missing", "a default alias that names no keyring", "DefaultAbsent"],
    ["absent", "a session without a Secret Service", "ServiceAbsent"],
  ] as const;

  for (const [state, situation, cause] of refusals) {
    test(`${situation} starts no Chrome, asks nothing, and reports the account locked with ${cause}`, async () => {
      expect(await attempt(state)).toEqual({
        started: false,
        cause,
        status: "locked",
        visits: 0,
        cookies: [],
        chrome: [],
        calls: { Unlock: 0, Prompt: 0, CreateCollection: 0, PerformPrompt: 0 },
      });
    }, 120_000);
  }
});
