import { describe, expect, test } from "bun:test";
import { maxBodyBytes } from "@ownmcp.dev/protocol/companion";
import { Effect, type Scope } from "effect";
import { maxHeldBytes } from "../src/holding.ts";
import { marker } from "../src/values.ts";
import { allTags, extensionId, flush, latest, mainFrame, pass, popup, popupUrl, ready, site, type World, withWorld } from "./stand-in.ts";

const other = "https://other.test";

const secret = "Zq8rT4vN2xK7pL9m";

const released = (made: World) => void made.patterns.add(`${site}/*`);

const network = (made: World, tab: number) => {
  const event = (method: string, params: object) => made.event(tab, `Network.${method}`, params);
  let at = 100;
  const timestamp = () => (at += 1);
  return {
    event,
    asks: (requestId: string, extra: { readonly url?: string; readonly headers?: object; readonly postData?: string; readonly documentURL?: string; readonly frameId?: string; readonly redirect?: object } = {}) => {
      const { url = `${site}/api/${requestId}`, headers = { Accept: "application/json" }, postData, documentURL = `${site}/home`, frameId = mainFrame, redirect } = extra;
      event("requestWillBeSent", {
        requestId,
        loaderId: "loader",
        documentURL,
        frameId,
        hasUserGesture: false,
        type: "Fetch",
        timestamp: timestamp(),
        wallTime: 1_800_000_000,
        initiator: { type: "script", url: `${site}/app.js`, stack: { callFrames: [{ functionName: "send", scriptId: "7", url: `${site}/app.js`, lineNumber: 3, columnNumber: 9 }] } },
        redirectHasExtraInfo: redirect !== undefined,
        ...(redirect === undefined ? {} : { redirectResponse: redirect }),
        request: {
          url,
          urlFragment: "#part",
          method: postData === undefined ? "GET" : "POST",
          headers,
          initialPriority: "High",
          mixedContentType: "none",
          referrerPolicy: "strict-origin-when-cross-origin",
          isSameSite: true,
          ...(postData === undefined ? {} : { postData, hasPostData: true, postDataEntries: [{ bytes: new TextEncoder().encode(postData).toBase64() }] }),
        },
      });
    },
    sends: (requestId: string, cookie = `sid=${secret}`) => event("requestWillBeSentExtraInfo", { requestId, associatedCookies: [], headers: { Cookie: cookie }, connectTiming: { requestTime: 1 } }),
    receives: (requestId: string, headers: object = {}) => event("responseReceivedExtraInfo", { requestId, blockedCookies: [], headers, statusCode: 200, resourceIPAddressSpace: "Local" }),
    answers: (requestId: string, extra: { readonly headers?: object; readonly hasExtraInfo?: boolean } = {}) =>
      event("responseReceived", {
        requestId,
        loaderId: "loader",
        timestamp: timestamp(),
        type: "Fetch",
        frameId: mainFrame,
        hasExtraInfo: extra.hasExtraInfo ?? true,
        response: { url: `${site}/api/${requestId}`, status: 200, statusText: "", headers: extra.headers ?? { "Content-Type": "application/json" }, mimeType: "application/json", remoteIPAddress: "127.0.0.1" },
      }),
    brings: (requestId: string, dataLength: number) => event("dataReceived", { requestId, timestamp: timestamp(), dataLength, encodedDataLength: dataLength }),
    ends: (requestId: string) => event("loadingFinished", { requestId, timestamp: timestamp(), encodedDataLength: 10 }),
    fails: (requestId: string) => event("loadingFailed", { requestId, timestamp: timestamp(), type: "Fetch", errorText: "net::ERR_ABORTED", canceled: true }),
  };
};

const whole = (net: ReturnType<typeof network>, id: string) => {
  net.asks(id);
  net.sends(id);
  net.receives(id);
  net.answers(id);
  net.ends(id);
};

const clicked = (made: World) =>
  Effect.gen(function* () {
    const tab = made.addTab(`${site}/home`);
    const desktop = yield* ready(made);
    const { say, state } = popup(made);
    say({ command: "startRecording", tab, origin: site });
    yield* flush;
    const answer = (tag: "recordStart" | "recordStop", outcome: object, place = -1) => {
      const id = desktop.tagged(tag).at(place)?.id ?? 0;
      desktop.native.receive({ version: 1, direction: "toExtension", generation: desktop.generation(), tag, kind: "answer", id, outcome });
    };
    return {
      made,
      tab,
      desktop,
      state,
      say,
      net: network(made, tab),
      start: Effect.andThen(Effect.sync(() => answer("recordStart", { kind: "started" })), flush),
      answer: (tag: "recordStart" | "recordStop", outcome: object, place = -1) => Effect.andThen(Effect.sync(() => answer(tag, outcome, place)), flush),
      stop: Effect.andThen(Effect.sync(() => say({ command: "stopRecording" })), flush),
      frames: () => desktop.tagged("recordFrame"),
      methods: () => desktop.tagged("recordFrame").map(({ method }) => method.replace("Network.", "")),
      bodies: () => desktop.tagged("recordFrame").flatMap(({ body }) => (body === undefined ? [] : [new TextDecoder().decode(Uint8Array.fromBase64(body))])),
      sent: () => JSON.stringify(desktop.native.sent),
      commands: () => made.debugged.map(({ method }) => method),
    };
  });

type Recording = Effect.Success<ReturnType<typeof clicked>>;

const recorded = (use: (recording: Recording) => Effect.Effect<void, unknown, Scope.Scope>, prepare: (made: World) => void = () => undefined) =>
  withWorld(
    (made) =>
      Effect.gen(function* () {
        const recording = yield* clicked(made);
        yield* recording.start;
        yield* use(recording);
      }),
    (made) => {
      released(made);
      prepare(made);
    },
  );

const all = ["requestWillBeSent", "responseReceived", "loadingFinished"];

describe("the start of a recording", () => {
  test("attaches nothing for ordinary browsing and a request", () =>
    withWorld(
      (made) =>
      Effect.gen(function* () {
        made.addTab(`${site}/home`);
        const desktop = yield* ready(made);
        desktop.request(1);
        yield* flush;
        expect(desktop.outcome(1)).toMatchObject({ kind: "reply" });
        expect(made.debugged).toEqual([]);
        expect(desktop.tagged("recordFrame")).toEqual([]);
      }),
      released,
    ));

  test("attaches after the desktop side agreed, sends the frames in order and detaches before the stop is shown", () =>
    withWorld(
      (made) =>
        Effect.gen(function* () {
          const { tab, desktop, start, stop, answer, state, net, methods, frames, commands } = yield* clicked(made);
          expect(desktop.tagged("recordStart")).toMatchObject([{ origin: site }]);
          expect(state()).toMatchObject({ recording: { state: "starting", origin: site } });
          expect(made.debugged).toEqual([]);

          yield* start;
          expect(commands()).toEqual(["attach", "Page.getFrameTree", "Network.enable"]);
          expect(state()).toMatchObject({ recording: { state: "running" } });
          whole(net, "1");
          yield* flush;
          whole(net, "2");
          yield* flush;
          expect(methods()).toEqual([...all, ...all]);
          expect(frames().map(({ sequence }) => sequence)).toEqual([0, 1, 2, 3, 4, 5]);
          expect([...new Set(frames().map(({ recording }) => recording))]).toEqual(desktop.tagged("recordStart").map(({ recording }) => recording));

          yield* stop;
          expect(made.attached.has(tab)).toBe(false);
          expect(state()).toMatchObject({ recording: { state: "stopping" } });
          expect(desktop.tagged("recordStop")).toHaveLength(1);
          yield* answer("recordStop", { kind: "saved" });
          expect(state()).toMatchObject({ recording: { state: "ended", outcome: "saved", missing: 0 } });
          net.asks("3");
          yield* flush;
          expect(frames()).toHaveLength(6);
        }),
      released,
    ));

  test.each([["unavailable"], ["full"]])("attaches nothing when the desktop side refuses as %s", (reason) =>
    withWorld(
      (made) =>
        Effect.gen(function* () {
          const { desktop, answer, state } = yield* clicked(made);
          yield* answer("recordStart", { kind: "refused", reason });
          expect(state()).toMatchObject({ recording: { state: "ended", outcome: "refused", reason } });
          expect(made.debugged).toEqual([]);
          expect(desktop.tagged("recordStop")).toEqual([]);
        }),
      released,
    ),
  );

  test("gives up after 10 s without an answer, and stops a recording that starts later", () =>
    withWorld(
      (made) =>
        Effect.gen(function* () {
          const { desktop, start, state } = yield* clicked(made);
          yield* pass("9 seconds");
          expect(state()).toMatchObject({ recording: { state: "starting" } });
          yield* pass("1 second");
          expect(state()).toMatchObject({ recording: { state: "ended", outcome: "unanswered" } });
          expect(desktop.tagged("recordStop")).toEqual([]);
          yield* start;
          expect(desktop.tagged("recordStop").map(({ recording }) => recording)).toEqual(desktop.tagged("recordStart").map(({ recording }) => recording));
          expect(made.debugged).toEqual([]);
        }),
      released,
    ));

  test.each([
    ["while the engine is away", (made: World) => latest(made).status("unavailable")],
    ["without recordFrame on the desktop side", (made: World) => latest(made).status("ready", allTags.filter((tag) => tag !== "recordFrame"))],
    ["at a site that is no longer released", (made: World) => made.revoke(site)],
  ])("never happens %s", (_, change) =>
    withWorld(
      (made) =>
        Effect.gen(function* () {
          const tab = made.addTab(`${site}/home`);
          const desktop = yield* ready(made);
          const { say, state } = popup(made);
          change(made);
          yield* flush;
          say({ command: "startRecording", tab, origin: site });
          yield* flush;
          expect(state()).toMatchObject({ recording: { state: "ended", outcome: "notStarted" } });
          expect(desktop.tagged("recordStart")).toEqual([]);
          expect(made.debugged).toEqual([]);
        }),
      released,
    ),
  );

  test("never comes from the desktop side, a page of a site or the injected script", () =>
    withWorld(
      (made) =>
        Effect.gen(function* () {
          const tab = made.addTab(`${site}/home`);
          const desktop = yield* ready(made);
          made.world.answer = () => undefined;
          desktop.request(1);
          yield* flush;
          const wanted = { command: "startRecording", tab, origin: site };
          made.documents[0]?.receive(wanted);
          for (const sender of [
            { id: extensionId, url: `${site}/home`, origin: site, tab: { id: tab }, frameId: 0 },
            { id: extensionId, url: `${popupUrl}#other` },
            { id: "b".repeat(32), url: popupUrl },
          ])
            made.connect("popup", sender).receive(wanted);
          desktop.native.receive({ version: 1, direction: "toExtension", generation: desktop.generation(), tag: "recordStart", kind: "call", id: 2, recording: "r", origin: site });
          yield* flush;
          expect(desktop.tagged("recordStart")).toEqual([]);
          expect(made.debugged).toEqual([]);
        }),
      released,
    ));

  test("waits for the running request of its tab and serves the tab no new one", () =>
    withWorld(
      (made) =>
        Effect.gen(function* () {
          const tab = made.addTab(`${site}/home`);
          const desktop = yield* ready(made);
          desktop.request(1);
          yield* flush;
          const first = desktop.outcome(1);
          const document = first !== undefined && "document" in first ? first.document : "";
          made.world.answer = () => undefined;
          desktop.request(2);
          yield* flush;

          const { say } = popup(made);
          say({ command: "startRecording", tab, origin: site });
          yield* flush;
          desktop.send("recordStart", { kind: "answer", id: desktop.tagged("recordStart")[0]?.id ?? 0, outcome: { kind: "started" } });
          yield* flush;
          expect(made.debugged).toEqual([]);
          made.documents.at(-1)?.receive({ kind: "redirected" });
          yield* flush;
          expect(made.attached.has(tab)).toBe(true);

          made.world.answer = () => ({ kind: "reply", status: 200, headers: {}, body: "" });
          desktop.request(3, { document });
          desktop.request(4);
          yield* flush;
          expect(desktop.outcome(3)).toEqual({ kind: "documentGone" });
          expect(desktop.outcome(4)).toMatchObject({ kind: "reply" });
          expect(made.documents.at(-1)?.tab).not.toBe(tab);
          expect(made.documents.filter((opened) => opened.tab === tab)).toHaveLength(2);
        }),
      released,
    ));

  test.each([
    ["the tab left the site during the wait", (made: World, tab: number) => made.navigate(tab, `${other}/`), []],
    ["the access went during the wait", (made: World) => made.revoke(site), []],
    ["Chrome refuses to attach", (made: World) => void (made.world.attachError = new Error("Another debugger is already attached")), []],
    ["the tab left the site during the attach", (made: World) => void (made.world.onAttached = (tab) => made.change(tab, { url: `${other}/` })), ["attach", "Page.getFrameTree", "detach"]],
  ] as const)("ends with a stop when %s", (_, change, debugged) =>
    withWorld(
      (made) =>
        Effect.gen(function* () {
          const { tab, desktop, start, answer, state, commands } = yield* clicked(made);
          change(made, tab);
          yield* start;
          expect(made.attached.size).toBe(0);
          expect(commands()).toEqual([...debugged]);
          expect(desktop.tagged("recordStop")).toHaveLength(1);
          yield* answer("recordStop", { kind: "saved" });
          expect(state()).toMatchObject({ recording: { state: "ended", outcome: "notStarted" } });
        }),
      released,
    ),
  );

  test("ignores a second start while one runs", () =>
    recorded(({ made, say, desktop, state }) =>
      Effect.gen(function* () {
        say({ command: "startRecording", tab: made.addTab(`${site}/second`), origin: site });
        yield* flush;
        expect(desktop.tagged("recordStart")).toHaveLength(1);
        expect(state()).toMatchObject({ recording: { state: "running" } });
      }),
    ));
});

describe("the end of a recording", () => {
  const held = ({ net }: Recording) => {
    net.asks("held");
    net.answers("held");
    net.ends("held");
    net.asks("open");
  };

  test.each([
    ["the main frame asks for another origin", ({ net }: Recording) => net.asks("away", { url: `${other}/`, documentURL: `${other}/` }), 3],
    ["the tab shows a page of another origin that asks for nothing", ({ made, tab }: Recording) => made.change(tab, { url: `${other}/` }), 2],
    ["the access is taken back", ({ made }: Recording) => made.revoke(site), 2],
    ["the person cancels it in Chrome's bar", ({ made, tab }: Recording) => made.cancel(tab), 2],
    ["the tab is closed", ({ made, tab }: Recording) => made.closeTab(tab), 2],
  ] as const)("drops what it holds and sends a stop when %s", (_, change, missing) =>
    recorded((recording) =>
      Effect.gen(function* () {
        const { made, tab, desktop, frames, answer, state, net } = recording;
        held(recording);
        yield* flush;
        change(recording);
        net.sends("held");
        net.receives("held");
        yield* flush;
        expect(made.attached.has(tab)).toBe(false);
        expect(desktop.tagged("recordStop")).toHaveLength(1);
        yield* answer("recordStop", { kind: "saved" });
        expect(state()).toMatchObject({ recording: { state: "ended", outcome: "saved", missing } });
        yield* pass("3 seconds");
        expect(frames()).toEqual([]);
      }),
    ),
  );

  test.each([
    ["the native port is lost", ({ desktop }: Recording) => desktop.native.drop()],
    ["the engine is away", ({ desktop }: Recording) => desktop.status("unavailable")],
  ] as const)("sends no stop and says that nothing was saved when %s", (_, change) =>
    recorded((recording) =>
      Effect.gen(function* () {
        const { made, tab, desktop, frames, state, net } = recording;
        held(recording);
        yield* flush;
        change(recording);
        net.sends("held");
        net.receives("held");
        yield* flush;
        expect(made.attached.has(tab)).toBe(false);
        expect(state()).toMatchObject({ connection: "unavailable", recording: { state: "ended", outcome: "notSaved", missing: 2 } });
        yield* pass("3 seconds");
        expect(frames()).toEqual([]);
        expect(desktop.tagged("recordStop")).toEqual([]);
      }),
    ),
  );

  test("holds every frame back until the page is known again", () =>
    recorded(({ made, tab, net, frames, methods }) =>
      Effect.gen(function* () {
        made.change(tab, { status: "loading" });
        whole(net, "1");
        net.event("webSocketFrameReceived", { requestId: "socket", timestamp: 1, response: { opcode: 1, mask: false, payloadData: "text" } });
        expect(frames()).toEqual([]);
        yield* flush;
        expect(methods()).toEqual(["webSocketFrameReceived", ...all]);
      }),
    ));

  test("holds the frames back while a newer look at the page is open", () =>
    recorded(({ made, tab, net, frames }) =>
      Effect.gen(function* () {
        const looks: Array<PromiseWithResolvers<unknown>> = [];
        made.world.commandOf = (method) => {
          if (method !== "Page.getFrameTree") return undefined;
          const look = Promise.withResolvers<unknown>();
          looks.push(look);
          return look.promise;
        };
        made.change(tab, { status: "loading" });
        made.change(tab, { status: "complete" });
        yield* flush;
        net.event("webSocketFrameSent", { requestId: "socket", timestamp: 1 });
        looks[0]?.resolve({ frameTree: { frame: { id: mainFrame, url: `${site}/home` } } });
        yield* flush;
        looks[1]?.resolve({ frameTree: { frame: { id: mainFrame, url: `${other}/` } } });
        yield* flush;
        expect(looks).toHaveLength(2);
        expect(frames()).toEqual([]);
      }),
    ));

  test("detaches what an earlier worker left behind and says that nothing was saved", () =>
    withWorld(
      (made) =>
        Effect.gen(function* () {
          expect(made.attached.size).toBe(0);
          expect(popup(made).state()).toMatchObject({ recording: { state: "ended", outcome: "notSaved", origin: site } });
          made.event(1, "Network.requestWillBeSent", {});
          expect((yield* ready(made)).tagged("recordFrame")).toEqual([]);
        }),
      (made) => {
        released(made);
        made.attached.add(made.addTab(`${site}/home`));
      },
    ));

  test("says when nobody confirms within 10 s that it is saved", () =>
    recorded(({ stop, state }) =>
      Effect.gen(function* () {
        yield* stop;
        yield* pass("9 seconds");
        expect(state()).toMatchObject({ recording: { state: "stopping" } });
        yield* pass("1 second");
        expect(state()).toMatchObject({ recording: { state: "ended", outcome: "unconfirmed" } });
      }),
    ));

  test("says why the desktop app lost it", () =>
    recorded(({ stop, answer, state }) =>
      Effect.gen(function* () {
        yield* stop;
        yield* answer("recordStop", { kind: "lost", reason: "full" });
        expect(state()).toMatchObject({ recording: { state: "ended", outcome: "lost", reason: "full" } });
      }),
    ));

  test.each([
    ["a blob of the page", `blob:${site}/0c1`],
    ["an address that holds its own script", "data:text/javascript,1"],
  ])("does not come when the page starts a worker from %s", (_, url) =>
    recorded(({ made, tab, desktop, net, frames }) =>
      Effect.gen(function* () {
        net.asks("worker", { url, documentURL: url });
        whole(net, "1");
        yield* flush;
        expect(made.attached.has(tab)).toBe(true);
        expect(desktop.tagged("recordStop")).toEqual([]);
        expect(new Set(frames().map(({ params }) => params["requestId"]))).toEqual(new Set(["1"]));
      }),
    ));

  test("comes when a blob of another origin takes the place of the page", () =>
    recorded(({ made, tab, net, frames }) =>
      Effect.gen(function* () {
        net.asks("1", { documentURL: `blob:${other}/0c1` });
        yield* flush;
        expect(made.attached.has(tab)).toBe(false);
        expect(frames()).toEqual([]);
      }),
    ));

  test("comes with a stop before the desktop side answered", () =>
    withWorld(
      (made) =>
        Effect.gen(function* () {
          const { tab, stop, state } = yield* clicked(made);
          yield* stop;
          expect(state()).toMatchObject({ recording: { state: "ended", outcome: "notStarted" } });
          expect(made.debugged.filter((one) => one.tab === tab)).toEqual([]);
        }),
      released,
    ));

  test("comes with a stop while the page does not answer", () =>
    withWorld(
      (made) =>
        Effect.gen(function* () {
          const { tab, desktop, start, stop } = yield* clicked(made);
          made.world.commandOf = () => new Promise(() => undefined);
          yield* start;
          yield* stop;
          expect(made.attached.has(tab)).toBe(false);
          expect(desktop.tagged("recordStop")).toHaveLength(1);
        }),
      released,
    ));

  test("gives the tab back to the requests", () =>
    recorded(({ made, tab, desktop, stop, answer }) =>
      Effect.gen(function* () {
        yield* stop;
        yield* answer("recordStop", { kind: "saved" });
        desktop.request(1);
        yield* flush;
        expect(desktop.outcome(1)).toMatchObject({ kind: "reply" });
        expect(made.documents.map((document) => document.tab)).toEqual([tab]);
      }),
      released,
    ));

  test("comes before a waiting update of the extension", () =>
    recorded(({ made, stop, answer }) =>
      Effect.gen(function* () {
        made.updateArrives();
        yield* flush;
        yield* stop;
        expect(made.world.reloads).toBe(0);
        yield* answer("recordStop", { kind: "saved" });
        yield* pass("5 seconds");
        expect(made.world.reloads).toBe(1);
      }),
    ));
});

const body = (text: string) => () => ({ body: text, base64Encoded: false });

describe("the values of the session", () => {
  test("never leave in a cookie, a header, an address, a posted text or a body", () =>
    recorded(
      ({ net, frames, bodies, sent }) =>
        Effect.gen(function* () {
          net.asks("1", { url: `${site}/api/${secret}?t=${secret}`, headers: { "X-Csrf": secret, Cookie: `sid=${secret}` }, postData: `{"t":"${secret}"}` });
          net.sends("1", `sid=${secret}; theme=dark; n=1`);
          net.receives("1", { "set-cookie": "next=Nx7Kq2Wv9Tz4; Path=/; HttpOnly" });
          net.answers("1", { headers: { "content-type": "application/json", "x-echo": secret, "Set-Cookie": "next=Nx7Kq2Wv9Tz4" } });
          net.ends("1");
          yield* flush;
          expect(frames()).toHaveLength(3);
          expect(frames()[0]?.params["request"]).toMatchObject({ url: `${site}/api/${marker}?t=${marker}`, headers: { "X-Csrf": marker }, postData: `{"t":"${marker}"}` });
          expect(bodies()).toEqual([`{"echo":"${marker}","next":"${marker}","theme":"dark","n":1}`]);
          expect(sent()).not.toContain(secret);
          expect(sent()).not.toMatch(/"(?:set-)?cookie"/iu);
        }),
      ({ world }) => void (world.bodyOf = body(`{"echo":"${secret}","next":"Nx7Kq2Wv9Tz4","theme":"dark","n":1}`)),
    ));

  test("go from a Base64 body whose type is text, and a body of an unknown type stays away", () =>
    recorded(
      ({ net, bodies }) =>
        Effect.gen(function* () {
          for (const [id, type] of [["1", "text/plain"], ["2", "image/png"]] as const) {
            net.asks(id);
            net.sends(id);
            net.receives(id);
            net.answers(id, { headers: { "Content-Type": type } });
            net.ends(id);
          }
          yield* flush;
          expect(bodies()).toEqual([`Größe ${marker}`]);
        }),
      ({ world }) => void (world.bodyOf = () => ({ body: new TextEncoder().encode(`Größe ${secret}`).toBase64(), base64Encoded: true })),
    ));

  test.each([
    ["after responseReceived", ["answers", "extra", "ends"]],
    ["after loadingFinished", ["answers", "ends", "extra"]],
    ["before requestWillBeSent", ["extra", "asks", "answers", "ends"]],
  ] as const)("are known in time when the extra events come %s", (_, order) =>
    recorded(
      ({ net, frames, bodies, sent }) =>
        Effect.gen(function* () {
          const steps = {
            asks: () => net.asks("1"),
            answers: () => net.answers("1", { headers: { "Content-Type": "application/json", "x-echo": secret } }),
            ends: () => net.ends("1"),
            extra: () => {
              net.receives("1");
              net.sends("1");
            },
          };
          if (order[0] === "answers") steps.asks();
          for (const step of order) {
            steps[step]();
            yield* flush;
          }
          expect(frames()).toHaveLength(3);
          expect(bodies()).toEqual([`["${marker}"]`]);
          expect(sent()).not.toContain(secret);
        }),
      ({ world }) => void (world.bodyOf = body(`["${secret}"]`)),
    ),
  );

  test("take the body with them when its bytes are no text", () =>
    recorded(
      ({ net, bodies, methods }) =>
        Effect.gen(function* () {
          whole(net, "1");
          yield* flush;
          expect(methods()).toEqual(all);
          expect(bodies()).toEqual([]);
        }),
      ({ world }) => void (world.bodyOf = () => ({ body: Uint8Array.from([0xff, 0xfe, 0x41]).toBase64(), base64Encoded: true })),
    ));

  test("take the body with them when the search for them would cost too much", () =>
    recorded(
      ({ net, frames, bodies }) =>
        Effect.gen(function* () {
          net.asks("1", { url: `${site}/api/items?t=darkmode-everywhere`, postData: "A".repeat(2 ** 20) });
          net.sends("1", `session=darkmode-everywhere; a=${"A".repeat(4000)}B`);
          net.receives("1");
          net.answers("1");
          net.ends("1");
          yield* flush;
          expect(frames().map(({ params }) => params["requestId"])).toEqual(["1", "1", "1"]);
          expect(frames()[0]?.params["request"]).toMatchObject({ url: `${site}/api/items?t=${marker}` });
          expect(frames()[0]?.params["request"]).not.toHaveProperty("postData");
          expect(bodies()).toEqual([]);
        }),
      ({ world }) => void (world.bodyOf = () => ({ body: "A".repeat(2 ** 20), base64Encoded: false })),
    ));

  test("take the address and the headers with them when even their plain parts cost too much", () =>
    recorded(({ net, frames }) =>
      Effect.gen(function* () {
        const words = "word ".repeat(800);
        net.asks("1", { url: `${site}/api/items?t=darkmode-everywhere`, headers: { "X-Words": words.repeat(60) } });
        net.sends("1", `session=darkmode-everywhere; token=${words}end`);
        net.receives("1");
        net.answers("1");
        yield* flush;
        expect(frames()[0]?.params["request"]).toMatchObject({ url: marker, headers: { "X-Words": marker } });
      }),
    ));

  test("are waited for at each hop of a redirect", () =>
    recorded(({ net, frames }) =>
      Effect.gen(function* () {
        net.asks("1");
        net.sends("1");
        net.asks("1", { redirect: { status: 302, headers: { Location: `/next?t=${secret}` } } });
        net.sends("1");
        net.receives("1");
        net.answers("1");
        net.ends("1");
        yield* flush;
        expect(frames()).toEqual([]);
        net.receives("1");
        yield* flush;
        expect(frames().map(({ params }) => params["redirectResponse"])).toEqual([undefined, { status: 302, headers: { Location: `/next?t=${marker}` } }, undefined, undefined]);
      }),
    ));

  test("take everything with them that is not plain when an announced event never comes", () =>
    recorded(
      ({ net, frames, methods, bodies }) =>
        Effect.gen(function* () {
          net.asks("1", { url: `${site}/api/items/${secret}?q=words&t=${secret}&${secret}==`, headers: { Accept: "application/json", "X-Csrf": secret }, postData: secret });
          net.sends("1", "theme=dark");
          net.answers("1", { headers: { "Content-Type": "application/json", "x-echo": secret } });
          net.ends("1");
          yield* flush;
          yield* pass("1999 millis");
          expect(frames()).toEqual([]);
          yield* pass("1 millis");
          expect(methods()).toEqual(all);
          expect(bodies()).toEqual([]);
          const { postData, url, headers } = frames()[0]?.params["request"] as { readonly postData?: string; readonly url: string; readonly headers: object };
          expect(postData).toBeUndefined();
          expect(url).toBe(`${site}/api/items/${marker}?q=words&t=${marker}&${marker}==`);
          expect(headers).toEqual({ Accept: "application/json", "X-Csrf": marker });
          expect(JSON.stringify(frames())).not.toContain(secret);
        }),
      ({ world }) => void (world.bodyOf = body(`["${secret}"]`)),
    ));

  test("take everything with them that is not plain when a request fails before it is known what it carried", () =>
    recorded(({ net, frames }) =>
      Effect.gen(function* () {
        net.asks("1", { headers: { "X-Csrf": secret } });
        net.fails("1");
        net.asks("2", { headers: { "X-Csrf": secret } });
        net.sends("2", `sid=${secret}`);
        net.fails("2");
        yield* flush;
        expect(frames().map(({ params }) => params["requestId"])).toEqual(["2", "2"]);
        yield* pass("2 seconds");
        expect(frames()).toHaveLength(4);
        expect(JSON.stringify(frames())).not.toContain(secret);
      }),
    ));
});

describe("what a frame holds", () => {
  test("is the listed fields alone, of the main frame alone, and no text of a socket", () =>
    recorded(({ net, frames }) =>
      Effect.gen(function* () {
        net.asks("sub", { frameId: "child", documentURL: `${other}/frame` });
        net.asks("1", { postData: "posted" });
        net.sends("1");
        net.receives("1");
        net.answers("1");
        net.brings("1", 4);
        net.event("webSocketFrameSent", { requestId: "socket", timestamp: 7, response: { opcode: 1, mask: true, payloadData: "private text" } });
        yield* flush;
        const stack = { callFrames: [{ scriptId: "7", lineNumber: 3, columnNumber: 9 }] };
        expect(frames().filter(({ method }) => method !== "Network.requestWillBeSent").map(({ params }) => params)).toEqual([
          { requestId: "1", timestamp: expect.any(Number), response: { status: 200, headers: { "Content-Type": "application/json" }, mimeType: "application/json" } },
          { requestId: "1", timestamp: expect.any(Number), dataLength: 4 },
          { requestId: "socket", timestamp: 7 },
        ]);
        expect(frames().find(({ method }) => method === "Network.requestWillBeSent")?.params).toEqual({
          requestId: "1",
          loaderId: "loader",
          frameId: mainFrame,
          type: "Fetch",
          timestamp: expect.any(Number),
          wallTime: 1_800_000_000,
          initiator: { stack },
          request: { url: `${site}/api/1`, method: "POST", headers: { Accept: "application/json" }, postData: "posted", hasPostData: true },
        });
      }),
    ));

  test.each([
    ["at the limit", 0, 1],
    ["one byte above it", 1, 0],
  ])("has the body %s", (_, above, count) =>
    recorded(
      ({ net, methods, bodies }) =>
        Effect.gen(function* () {
          whole(net, "1");
          yield* flush;
          expect(methods()).toEqual(all);
          expect(bodies()).toHaveLength(count);
        }),
      ({ world }) => void (world.bodyOf = body("a".repeat(maxBodyBytes + above))),
    ),
  );

  test("goes without its posted text when it is larger than a message may be", () =>
    recorded(({ net, frames, methods }) =>
      Effect.gen(function* () {
        net.asks("1", { headers: { "X-Long": "a".repeat(100_000) }, postData: "\u0001".repeat(2_088_960) });
        net.sends("1");
        net.receives("1");
        net.answers("1");
        yield* flush;
        expect(methods()).toEqual(["requestWillBeSent", "responseReceived"]);
        expect(frames()[0]?.params["request"]).not.toHaveProperty("postData");
      }),
    ));

  test("asks for no body above the limit", () =>
    recorded(({ net, commands, methods }) =>
      Effect.gen(function* () {
        net.asks("1");
        net.sends("1");
        net.receives("1");
        net.answers("1");
        net.brings("1", maxBodyBytes + 1);
        net.ends("1");
        yield* flush;
        expect(methods()).toEqual(["requestWillBeSent", "responseReceived", "dataReceived", "loadingFinished"]);
        expect(commands()).not.toContain("Network.getResponseBody");
      }),
    ));

  test("has no body once the held ones reach the bound, and has one again after they left", () =>
    recorded(
      ({ net, frames }) =>
        Effect.gen(function* () {
          const count = maxHeldBytes / maxBodyBytes;
          const bodiesOf = () => frames().flatMap(({ params, body: sent }) => (sent === undefined ? [] : [params["requestId"]]));
          for (let id = 0; id < count; id += 1) {
            net.asks(`${id}`);
            net.answers(`${id}`);
            net.ends(`${id}`);
            yield* flush;
          }
          for (let id = 0; id < count; id += 1) {
            net.sends(`${id}`);
            net.receives(`${id}`);
          }
          yield* flush;
          expect(frames()).toHaveLength(count * 3);
          expect(bodiesOf()).toEqual(Array.from({ length: count - 1 }, (_, id) => `${id}`));
          whole(net, "last");
          yield* flush;
          expect(bodiesOf().at(-1)).toBe("last");
        }),
      ({ world }) => void (world.bodyOf = body("a".repeat(maxBodyBytes))),
    ));
});

describe("the click on stop", () => {
  test("waits for the missing event of a request that has ended", () =>
    recorded(
      ({ made, tab, net, stop, desktop, frames, bodies }) =>
        Effect.gen(function* () {
          net.asks("1");
          net.answers("1");
          net.ends("1");
          yield* stop;
          yield* pass("1 second");
          expect(desktop.tagged("recordStop")).toEqual([]);
          expect(made.attached.has(tab)).toBe(true);
          net.sends("1");
          net.receives("1");
          yield* flush;
          expect(bodies()).toEqual([`["${marker}"]`]);
          expect(frames()).toHaveLength(3);
          expect(desktop.messages().at(-1)?.tag).toBe("recordStop");
        }),
      ({ world }) => void (world.bodyOf = body(`["${secret}"]`)),
    ));

  test("waits for a body that is still being fetched", () => {
    const fetched = Promise.withResolvers<object>();
    return recorded(
      ({ net, stop, desktop, bodies }) =>
        Effect.gen(function* () {
          whole(net, "1");
          yield* stop;
          yield* pass("1 second");
          expect(desktop.tagged("recordStop")).toEqual([]);
          fetched.resolve({ body: "[1]", base64Encoded: false });
          yield* flush;
          expect(bodies()).toEqual(["[1]"]);
          expect(desktop.messages().at(-1)?.tag).toBe("recordStop");
        }),
      ({ world }) => void (world.bodyOf = () => fetched.promise),
    );
  });

  test("waits no longer than 2 s for a body", () =>
    recorded(
      ({ net, stop, desktop, methods, bodies }) =>
        Effect.gen(function* () {
          whole(net, "1");
          yield* stop;
          yield* pass("3 seconds");
          expect(methods()).toEqual(all);
          expect(bodies()).toEqual([]);
          expect(desktop.messages().at(-1)?.tag).toBe("recordStop");
        }),
      ({ world }) => void (world.bodyOf = () => new Promise(() => undefined)),
    ));

  test("ends the wait after 2 s, takes no new request and sends an unanswered one without its values", () =>
    recorded(({ net, stop, answer, state, desktop, frames }) =>
      Effect.gen(function* () {
        net.asks("open", { headers: { "X-Csrf": secret }, postData: secret });
        net.asks("ended");
        net.answers("ended");
        net.ends("ended");
        yield* stop;
        net.asks("later");
        yield* pass("2 seconds");
        expect(new Set(frames().map(({ params }) => params["requestId"]))).toEqual(new Set(["open", "ended"]));
        expect(JSON.stringify(frames())).not.toContain(secret);
        expect(desktop.messages().at(-1)?.tag).toBe("recordStop");
        yield* answer("recordStop", { kind: "saved" });
        expect(state()).toMatchObject({ recording: { outcome: "saved", missing: 0 } });
      }),
    ));

  test("sends nothing more when the access goes during the wait", () =>
    recorded(({ made, net, stop, answer, state, frames }) =>
      Effect.gen(function* () {
        net.asks("1");
        net.answers("1");
        net.ends("1");
        yield* stop;
        made.revoke(site);
        yield* pass("3 seconds");
        expect(frames()).toEqual([]);
        yield* answer("recordStop", { kind: "saved" });
        expect(state()).toMatchObject({ recording: { outcome: "saved", missing: 1 } });
      }),
    ));
});
