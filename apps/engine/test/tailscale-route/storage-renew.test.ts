import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { isListedAttempt } from "@ownmcp.dev/contracts/device-activity";
import { unavailable } from "@ownmcp.dev/mirror/credential";
import { DateTime, Effect } from "effect";
import { stores } from "../../src/daemon.ts";
import { registrationsFile, registrationsMarker } from "../../src/mirror-layout.ts";
import { stdio } from "../../src/profiles.ts";
import { onDisk } from "../full-disk.ts";
import { scratch } from "../harness.ts";
import { fileCredentials, keyFile, servicesAt } from "../mirror-start.ts";
import { enrolled, enrolmentOf, fixtureSite, integration, platformAt, runDaemon, scriptedLease, seedAccounts, sourceWith, testEndpoint } from "../platform-engine.ts";
import { gate, inRegistry } from "../registered-accounts.ts";
import { closeRoutes, issuer, onEnd, until, within } from "./harness.ts";
import { moving } from "./issuer.ts";
import { breakable, conversation, message, outcomeOf, read, type Served, servedAt, type ServedOptions } from "./served.ts";
import { metadata, refusalOf } from "./sign-in.ts";
import { allReady, answered, type Asked, checked, refusalIn, renewal, statesOf } from "./storage-answers.ts";

afterEach(closeRoutes);

const openFilesMove = process.platform !== "win32";

const keyOf = (root: string) => keyFile(root, { purpose: "issuer", account: "registrations", generation: "0" });

const withRegistrations = { ...allReady, registrations: "ready" };

const renewedIn = async (engine: Asked) => (await checked(engine)).flatMap(({ store, renewedAt }) => (renewedAt === null ? [] : [[store, DateTime.formatIso(renewedAt)]]));

const textIn = (answer: object) => JSON.stringify(answer);

const asideOf = (root: string) => fs.readdirSync(path.dirname(registrationsFile(root))).filter((name) => name.startsWith("registrations.") && name.includes(".lost"));

const bytesOf = (file: string) => (fs.existsSync(file) ? String(Bun.hash(fs.readFileSync(file))) : "none");

const withAccounts = async (root: string) => {
  await inRegistry(root, ({ enrol }) => Effect.forEach(["a", "b"], (account) => enrol(account, integration, "several")));
  await seedAccounts(root);
};

const template = scratch("renewal-template");

const made = async () => {
  await withAccounts(template);
  const engine = await servedAt({ root: template });
  await engine.switchOn();
  const A = await engine.signedIn();
  await (await engine.local()).called("send_message", message);
  await engine.stop();
  return A;
};

let signedIn: ReturnType<typeof made> | undefined;

const arrival = (clientId: string) => ({ by: { kind: "registration", issuer, clientId }, action: "first sign-in", target: { clientId, name: metadata.client_name }, outcome: { kind: "signed_in" } }) as const;

const world = async (root = scratch("renewal")) => {
  const A = await (signedIn ??= made());
  fs.cpSync(template, root, { recursive: true });
  return { root, A, time: moving() };
};

const served = async (options: ServedOptions) => {
  const engine = await servedAt(options);
  await engine.switchOn();
  return engine;
};

const overwritten = (file: string, from: number, to?: number) => fs.writeFileSync(file, fs.readFileSync(file).fill(0x55, from, to));

const written = (root: string, statement: string) =>
  Effect.runPromise(Effect.flatMap(stores.registrations(registrationsFile(root), "retained"), (sql) => sql.unsafe(statement)).pipe(Effect.scoped, Effect.provide(servicesAt(root))));

const losses = {
  "without its file": { lose: (root: string) => fs.rmSync(registrationsFile(root)), state: "missing" },
  "without its key": { lose: (root: string) => fs.rmSync(keyOf(root)), state: "key_missing" },
  "with another key": { lose: (root: string) => fs.writeFileSync(keyOf(root), new Uint8Array(32).fill(8)), state: "unreadable" },
  "with a damaged first page": { lose: (root: string) => overwritten(registrationsFile(root), 512, 4096), state: "unreadable" },
  "with damage behind the first page": { lose: (root: string) => overwritten(registrationsFile(root), 4096), state: "unreadable" },
  "with an empty file": { lose: (root: string) => fs.writeFileSync(registrationsFile(root), ""), state: "unreadable" },
  "with a row that does not read": { lose: (root: string) => written(root, "UPDATE registration SET redirects = 'no list'"), state: "unreadable" },
} as const;

const lossNames = Object.keys(losses) as ReadonlyArray<keyof typeof losses>;

describe("a device that never had the route", () => {
  test("names no store of the registrations, starts none, and asks the key service nothing about it", async () => {
    const root = scratch("renewal-never");
    await withAccounts(root);
    const asked: string[] = [];
    const base = fileCredentials(root);
    const fixture = platformAt(root, { credentials: { ...base, lookup: (ref) => Effect.andThen(Effect.sync(() => void asked.push(ref.purpose)), base.lookup(ref)) } });
    const target = testEndpoint(scratch("renewal-endpoint"));
    const daemon = runDaemon(fixture.place, target, undefined, enrolmentOf(sourceWith([enrolled("a")]), scriptedLease(() => Effect.succeed(fixtureSite().executor)).lease));
    onEnd(async () => void (await daemon.stop()));
    await daemon.announced;
    const answers = { states: Object.keys(await statesOf({ target })), missing: await renewal({ target }), renewal: await renewal({ target }, "registrations"), after: Object.keys(await statesOf({ target })) };
    expect({ ...answers, looked: asked.includes("issuer"), keys: fixture.createdKeys().filter((key) => key.startsWith("issuer")), files: [registrationsFile(root), registrationsMarker(root)].filter((file) => fs.existsSync(file)) }).toEqual({
      states: ["journal", "settings", "accounts", "account_list"],
      missing: expect.objectContaining({ renewed: null }),
      renewal: { _tag: "InputInvalid", paths: ["/store"], details: [{ origin: "core", text: "No assistant signed in over the private network on this device, so there is no store to renew. Nothing was changed." }] },
      after: ["journal", "settings", "accounts", "account_list"],
      looked: false,
      keys: [],
      files: [],
    });
  });

  test("builds neither a carrier nor credentials for a look at an empty data folder or a renewal in it", async () => {
    const root = scratch("renewal-never");
    const { place, builds } = platformAt(root);
    const target = testEndpoint(scratch("renewal-endpoint"));
    const daemon = runDaemon(place, target, undefined, enrolmentOf(sourceWith([]), scriptedLease(() => Effect.succeed(fixtureSite().executor)).lease));
    onEnd(async () => void (await daemon.stop()));
    await daemon.announced;
    const answers = [await statesOf({ target }), refusalIn(await renewal({ target })), refusalIn(await renewal({ target }, "registrations"))];
    expect({ answers, builds: builds() }).toEqual({ answers: [allReady, "answered", "InputInvalid"], builds: { carrier: 0, credentials: 0 } });
  });
});

describe("a device whose first switch-on fails", () => {
  const tried = ({ store }: Served) => Effect.runPromise(Effect.match(store.provisioned, { onFailure: ({ refusal, cause }): unknown => ({ refusal, isMissing: textIn(Object(cause)).includes("StoreMissing") }), onSuccess: () => "answered" }));

  const listed = async (engine: Served) => (await answered(engine, (client) => client["client list"]({}))).registrations;

  test("because of a locked key service tells each caller and storage check so, until the key service answers", async () => {
    const root = scratch("renewal-first");
    await withAccounts(root);
    let isLocked = true;
    const engine = await servedAt({ root, fixture: { unavailable: ({ purpose }) => purpose === "issuer" && isLocked, cause: "ItemLocked" } });
    const before = await statesOf(engine);
    const refused = await Promise.all([tried(engine), tried(engine)]);
    const during = { states: await statesOf(engine), renewal: await renewal(engine, "registrations"), listed: await listed(engine) };
    isLocked = false;
    const after = { states: await statesOf(engine), files: [registrationsFile(root), registrationsMarker(root)].filter((file) => fs.existsSync(file)) };
    const locked = { _tag: "StoreLocked", keyringLocked: true } as const;
    expect({ before, refused, during, after, again: await tried(engine), then: await statesOf(engine) }).toEqual({
      before: allReady,
      refused: [
        { refusal: locked, isMissing: false },
        { refusal: locked, isMissing: false },
      ],
      during: { states: { ...allReady, registrations: "locked" }, renewal: locked, listed: [] },
      after: { states: allReady, files: [] },
      again: "answered",
      then: withRegistrations,
    });
  });

  test("because of a full disk tells storage check so, until there is space", async () => {
    await onDisk("renewal-first-full", async (disk) => {
      await withAccounts(disk.root);
      const engine = await servedAt({ root: disk.root, fixture: { carrier: disk.carrier } });
      const before = await statesOf(engine);
      disk.fill();
      const refused = await tried(engine);
      const during = { states: await statesOf(engine), renewal: refusalIn(await renewal(engine, "registrations")) };
      disk.free();
      const after = await statesOf(engine);
      const again = await tried(engine);
      const then = await statesOf(engine);
      await engine.stop();
      expect({ before, refused, during, after, again, then }).toEqual({
        before: allReady,
        refused: { refusal: { _tag: "StoreLocked" }, isMissing: false },
        during: { states: { ...allReady, registrations: "unknown storage_full" }, renewal: "StorageFull" },
        after: allReady,
        again: "answered",
        then: withRegistrations,
      });
    });
  });
});

describe("a lost store of the registrations", () => {
  test.each(lossNames)("%s: the page sends the owner to storage check, which names the store, and storage renew says what is lost and changes nothing", async (loss) => {
    const { root, A, time } = await world();
    const { lose, state } = losses[loss];
    await lose(root);
    const before = bytesOf(registrationsFile(root));
    const engine = await served({ root, time });
    const page = await engine.authorizing(A.id);
    const seen = { page: [page.status, page.text.includes('run "ownmcp storage check" on that device')], bearer: await engine.list(A.access), states: await statesOf(engine), told: await renewal(engine) };
    expect({ ...seen, bytes: bytesOf(registrationsFile(root)), aside: asideOf(root) }).toEqual({
      page: [503, true],
      bearer: 503,
      states: { ...allReady, registrations: `${state} renew` },
      told: { renewed: null, missing: [{ store: "registrations", state, file: registrationsFile(root), restartFirst: false, canRenew: true, lost: ["assistant_sign_ins", "assistant_rights"] }], usedLimits: [] },
      bytes: before,
      aside: [],
    });
  });

  const kept = async (engine: Served) => {
    const answers = await answered(engine, (client) =>
      Effect.all([client["account list"]({}), client["limit show"]({ account: "a" }), client["client access"]({ principal: stdio("default") }), client["attempt show"]({ tool: "send_message", account: "a", intentId: "i-1" })]),
    );
    return answers.map(textIn);
  };

  test.each(lossNames)("%s: starts anew without a restart, keeps the old file, and nothing that was signed in before works again", async (loss) => {
    const { root, A, time } = await world();
    await losses[loss].lose(root);
    const old = bytesOf(registrationsFile(root));
    const engine = await served({ root, time });
    const before = await kept(engine);
    const answer = await renewal(engine, "registrations");
    const after = await kept(engine);
    const former = { bearer: await engine.list(A.access), refresh: refusalOf(await engine.refresh(A.id, A.refresh)), page: (await engine.authorizing(A.id)).status };
    const B = await engine.signedIn();
    const local = outcomeOf(await (await engine.local()).called("get_conversation", conversation));
    const listed = (await answered(engine, (client) => client["client list"]({}))).registrations?.map(({ clientId }) => clientId);
    const { attempts } = await answered(engine, (client) => client["activity device"]({}));
    const first = { bearer: await engine.list(B.access), states: await statesOf(engine), renewed: await renewedIn(engine) };
    await engine.stop();
    const next = await served({ root, time });
    const later = { former: await next.list(A.access), bearer: await next.list(B.access), renewed: await renewedIn(next) };
    const at = new Date(time.clock.currentTimeMillisUnsafe()).toISOString();
    expect({ answer, after, former, local, listed, first, later, activity: attempts.filter(isListedAttempt).map(({ by, action, target, outcome }) => ({ by, action, target, outcome })), marker: fs.existsSync(registrationsMarker(root)), aside: asideOf(root).map((name) => bytesOf(path.join(path.dirname(registrationsFile(root)), name))) }).toEqual({
      answer: { renewed: "registrations", missing: [], usedLimits: [] },
      after: before,
      former: { bearer: 401, refresh: [400, "invalid_grant"], page: 400 },
      local: read,
      listed: [B.id],
      first: { bearer: 200, states: withRegistrations, renewed: [["registrations", at]] },
      later: { former: 401, bearer: 200, renewed: [["registrations", at]] },
      activity: [arrival(B.id), { by: { kind: "owner", face: null }, action: "storage renew", target: "registrations", outcome: { kind: "renewed" } }, arrival(A.id)],
      marker: true,
      aside: old === "none" ? [] : [old],
    });
    const lines = [...engine.logs, ...next.logs].join("\n");
    expect([A.id, A.access, A.refresh, B.id, B.access, B.refresh, "secret-"].filter((secret) => lines.includes(secret))).toEqual([]);
  });

  test("with a broken key offers no new store and keeps the file", async () => {
    const { root, time } = await world();
    fs.writeFileSync(keyOf(root), new Uint8Array(31).fill(8));
    const before = bytesOf(registrationsFile(root));
    const engine = await served({ root, time });
    expect({ states: await statesOf(engine), renewal: refusalIn(await renewal(engine, "registrations")), bytes: bytesOf(registrationsFile(root)), aside: asideOf(root) }).toEqual({
      states: { ...allReady, registrations: "key_malformed" },
      renewal: "StoreRefused key_malformed",
      bytes: before,
      aside: [],
    });
  });

  test("whose new key the key service refuses keeps its file and can be renewed afterwards", async () => {
    const { root, time } = await world();
    fs.rmSync(keyOf(root));
    const before = bytesOf(registrationsFile(root));
    let isRefusing = true;
    const base = fileCredentials(root);
    const engine = await served({ root, time, fixture: { credentials: { ...base, create: (ref, key) => (isRefusing ? Effect.succeed(unavailable("Denied")) : base.create(ref, key)) } } });
    const refused = { renewal: refusalIn(await renewal(engine, "registrations")), bytes: bytesOf(registrationsFile(root)), aside: asideOf(root), state: (await statesOf(engine))["registrations"] };
    isRefusing = false;
    expect({ refused, renewal: refusalIn(await renewal(engine, "registrations")), aside: asideOf(root).length }).toEqual({ refused: { renewal: "StoreLocked", bytes: before, aside: [], state: "key_missing renew" }, renewal: "answered", aside: 1 });
  });

  test("lets each request with an old sign-in wait for a renewal that runs, and answers from the new store", async () => {
    const { root, A, time } = await world();
    fs.rmSync(keyOf(root));
    const creating = gate();
    const base = fileCredentials(root);
    const engine = await served({ root, time, fixture: { credentials: { ...base, create: (ref, key) => Effect.andThen(creating.wait, base.create(ref, key)) } } });
    const { verify, usable, rotate } = engine.store;
    const arrived = new Set<string>();
    const arriving = <B, E>(name: string, step: Effect.Effect<B, E>) => Effect.andThen(Effect.sync(() => void arrived.add(name)), step);
    Object.assign(engine.store, { verify: (...given: Parameters<typeof verify>) => arriving("bearer", verify(...given)), usable: (...given: Parameters<typeof usable>) => arriving("page", usable(...given)), rotate: (...given: Parameters<typeof rotate>) => arriving("refresh", rotate(...given)) } satisfies Partial<Served["store"]>);
    const renewing = renewal(engine, "registrations");
    await creating.reached;
    const asking = Promise.all([engine.list(A.access), engine.refresh(A.id, A.refresh), engine.authorizing(A.id)]);
    await until(() => arrived.size === 3, 20_000);
    creating.open();
    const [bearer, refresh, page] = await asking;
    expect({ renewal: refusalIn(await renewing), bearer, refresh: refusalOf(refresh), page: page.status }).toEqual({ renewal: "answered", bearer: 401, refresh: [400, "invalid_grant"], page: 400 });
  });

  test("whose file comes back opens again with its sign-ins, and a renewal then changes nothing", async () => {
    const { root, A, time } = await world();
    fs.renameSync(registrationsFile(root), `${registrationsFile(root)}.away`);
    const engine = await served({ root, time });
    const gone = await engine.list(A.access);
    fs.renameSync(`${registrationsFile(root)}.away`, registrationsFile(root));
    expect({ gone, renewal: refusalIn(await renewal(engine, "registrations")), bearer: await engine.list(A.access), states: await statesOf(engine), aside: asideOf(root) }).toEqual({ gone: 503, renewal: "InputInvalid", bearer: 200, states: withRegistrations, aside: [] });
  });
});

describe("a store of the registrations that is there and closed", () => {
  test("because its rows could not be read at the start opens with its sign-ins at the next request after they can", async () => {
    const { root, A, time } = await world();
    const { state, fixture } = breakable();
    state.read = true;
    const engine = await served({ root, time, fixture });
    const during = await engine.list(A.access);
    delete state.read;
    expect({ during, after: await engine.list(A.access), states: await statesOf(engine) }).toEqual({ during: 503, after: 200, states: withRegistrations });
  });

  test("is looked for once in a locked key service by each storage check", async () => {
    const { root, time } = await world();
    const base = fileCredentials(root);
    let looks = 0;
    const locked = Effect.sync(() => {
      looks += 1;
      return unavailable("ItemLocked");
    });
    const engine = await served({ root, time, fixture: { credentials: { ...base, lookup: (ref) => (ref.purpose === "issuer" ? locked : base.lookup(ref)) } } });
    const seen: Array<readonly [string | undefined, number]> = [];
    for (let check = 0; check < 2; check += 1) {
      looks = 0;
      seen.push([(await statesOf(engine))["registrations"], looks]);
    }
    expect(seen).toEqual([["locked", 1], ["locked", 1]]);
  });

  test("is locked with the key service, starts nothing new, and opens at the next look after the unlock", async () => {
    const { root, A, time } = await world();
    let isLocked = true;
    const engine = await served({ root, time, fixture: { unavailable: ({ purpose }) => purpose === "issuer" && isLocked, cause: "ItemLocked" } });
    const during = { states: await statesOf(engine), renewal: await renewal(engine, "registrations") };
    isLocked = false;
    const after = await statesOf(engine);
    expect({ during, after, bearer: await engine.list(A.access), aside: asideOf(root) }).toEqual({
      during: { states: { ...allReady, registrations: "locked" }, renewal: { _tag: "StoreLocked", keyringLocked: true } },
      after: withRegistrations,
      bearer: 200,
      aside: [],
    });
  });

  test("tells a newer version, and starts nothing new", async () => {
    const { root, time } = await world();
    await written(root, "INSERT INTO effect_sql_migrations (migration_id, name) VALUES (99, 'newer')");
    const before = bytesOf(registrationsFile(root));
    const engine = await served({ root, time });
    expect({ states: await statesOf(engine), renewal: refusalIn(await renewal(engine, "registrations")), bytes: bytesOf(registrationsFile(root)), aside: asideOf(root) }).toEqual({
      states: { ...allReady, registrations: "unknown newer_version" },
      renewal: "StoreRefused newer_version",
      bytes: before,
      aside: [],
    });
  });

  test("tells a full disk, and opens with its sign-ins once there is space", async () => {
    await onDisk("renewal-full", async (disk) => {
      const { A, time } = await world(disk.root);
      disk.fill();
      const engine = await served({ root: disk.root, time, fixture: { carrier: disk.carrier } });
      const during = (await statesOf(engine))["registrations"];
      disk.free();
      const after = { states: await statesOf(engine), bearer: await engine.list(A.access) };
      await engine.stop();
      expect({ during, after }).toEqual({ during: "unknown storage_full", after: { states: withRegistrations, bearer: 200 } });
    });
  });

  test("a disk that gets full at any write of the new store leaves the old one in its place, and the renewal works once there is space", async () => {
    await onDisk("renewal-writes", async (disk) => {
      const { root } = disk;
      const { time } = await world(root);
      fs.rmSync(keyOf(root));
      const old = bytesOf(registrationsFile(root));
      const engine = await served({ root, time, fixture: { carrier: disk.carrier } });
      const seen: Array<unknown> = [];
      let answer = "";
      for (let write = 1; write < 40 && answer !== "answered"; write += 1) {
        disk.fillAtWrite(write);
        answer = refusalIn(await renewal(engine, "registrations"));
        disk.free();
        if (answer !== "answered") seen.push([answer, bytesOf(registrationsFile(root)) === old, asideOf(root), (await statesOf(engine))["registrations"]]);
      }
      const aside = asideOf(root).map((name) => bytesOf(path.join(path.dirname(registrationsFile(root)), name)));
      const states = await statesOf(engine);
      await engine.stop();
      expect(seen.length).toBeGreaterThan(0);
      expect({ seen, answer, aside, states }).toEqual({ seen: seen.map(() => ["StorageFull", true, [], "key_missing renew"]), answer: "answered", aside: [old], states: withRegistrations });
    });
  }, 60_000);
});

describe("a store of the registrations that changes while its route is open", () => {
  const changes = {
    "is gone": { change: (file: string) => fs.renameSync(file, `${file}.away`), state: "missing restart" },
    "is another file": {
      change: (file: string) => {
        fs.renameSync(file, `${file}.away`);
        fs.copyFileSync(`${file}.away`, file);
      },
      state: "unknown restart",
    },
  } as const;

  test.skipIf(!openFilesMove).each(Object.keys(changes) as ReadonlyArray<keyof typeof changes>)("that %s takes no sign-in and no renewal, lets nobody in from the second request on, and the restart that it asks for ends the open listens before a new store", async (name) => {
    const { root, A, time } = await world();
    const { change, state } = changes[name];
    const engine = await served({ root, time });
    const listening = await engine.listening(A.access);
    change(registrationsFile(root));
    const refused = await renewal(engine, "registrations");
    const during = {
      states: await statesOf(engine),
      asked: textIn(refused).includes("Quit OwnMCP and open it again"),
      refused: refusalIn(refused),
      registering: refusalOf(await engine.registering()),
      bearer: await engine.list(A.access),
      told: textIn(await renewal(engine)).includes('"restartFirst":true'),
      aside: asideOf(root),
    };
    await engine.stop();
    await within(listening.ended());
    fs.rmSync(registrationsFile(root), { force: true });
    const next = await served({ root, time });
    const lost = await statesOf(next);
    const answer = refusalIn(await renewal(next, "registrations"));
    expect({ during, lost, answer, bearer: await next.list(A.access), refresh: refusalOf(await next.refresh(A.id, A.refresh)) }).toEqual({
      during: { states: { ...allReady, registrations: state }, asked: true, refused: "InputInvalid", registering: [503, "temporarily_unavailable"], bearer: 503, told: state === "missing restart", aside: [] },
      lost: { ...allReady, registrations: "missing renew" },
      answer: "answered",
      bearer: 401,
      refresh: [400, "invalid_grant"],
    });
  });

  test.skipIf(!openFilesMove)("goes on with its sign-ins once the file itself is back", async () => {
    const { root, A, time } = await world();
    const engine = await served({ root, time });
    fs.renameSync(registrationsFile(root), `${registrationsFile(root)}.away`);
    const gone = [refusalOf(await engine.registering()), await engine.list(A.access)];
    fs.renameSync(`${registrationsFile(root)}.away`, registrationsFile(root));
    expect({ gone, bearer: await engine.list(A.access), states: await statesOf(engine) }).toEqual({ gone: [[503, "temporarily_unavailable"], 503], bearer: 200, states: withRegistrations });
  });
});

test("no assistant finds storage check or storage renew, on this device or on the private network", async () => {
  const { root, A, time } = await world();
  const engine = await served({ root, time });
  const local = await engine.local();
  const names = ["ownmcp_storage_check", "ownmcp_storage_renew"];
  const answers = [];
  for (const name of names) answers.push([outcomeOf(await local.called(name, { store: "registrations" })), outcomeOf((await engine.called(A.access, name, { store: "registrations" })).body)]);
  const tools = [...(await local.listed()), ...(await engine.toolsOf(A.access))];
  expect({ found: tools.filter((name) => names.includes(name)), refused: answers.flat().every((answer) => typeof answer === "number" || answer === "GrantDenied"), states: await statesOf(engine), aside: asideOf(root) }).toEqual({ found: [], refused: true, states: withRegistrations, aside: [] });
});
