import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { Duration, Effect, Schema, type Scope } from "effect";
import type { Write } from "./case.ts";
import { Happening, type Sent } from "./happening.ts";

export const socketOrigin = "wss://chat.invented.example";

export const namedAddress = (host: string) => socketOrigin.replace("//", `//${host}.`);

export const inventedDomain = "invented.example";

export const callOrigin = `https://chat.${inventedDomain}`;

export const fileHosts = "https://*.files.invented.example";

export const clientHeader = "x-invented-client";

export const sizeHeader = "x-invented-size";

export const digestHeader = "x-invented-sha256";

export const Pushed = Schema.Struct({ number: Schema.Int, happening: Happening, again: Schema.optionalKey(Schema.Literal(true)) });

export const Welcome = Schema.Struct({ welcome: Schema.Literal(true), numbering: Schema.String });

export const Hello = Schema.Struct({ hello: Schema.Struct({ token: Schema.NullOr(Schema.String), after: Schema.NullOr(Schema.Struct({ numbering: Schema.String, place: Schema.String })), signsIn: Schema.Boolean }) });

const FromClient = Schema.Union([Hello, Schema.Struct({ took: Schema.Int }), Schema.Struct({ secrets: Schema.Record(Schema.String, Schema.String) })]);

const decodeClient = Schema.decodeUnknownSync(FromClient);

const decodeWrite = Schema.decodeUnknownSync(Schema.Struct({ key: Schema.String, chat: Schema.String, id: Schema.optionalKey(Schema.String), text: Schema.optionalKey(Schema.String), scope: Schema.optionalKey(Schema.Literals(["self", "everyone"])), files: Schema.optionalKey(Schema.Array(Schema.Struct({ upload: Schema.String, name: Schema.String, contentType: Schema.String }))) }));

const renewalTime = Duration.seconds(6);

const savingTime = Duration.millis(100);

const dropped = ({ signal }: Request) => new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));

const lookup = "/post";

const sentAt = "2026-12-01T12:00:00.000Z";

const operations = { "/send": "post", "/edit": "edit", "/delete": "delete" } as const;

const isWrite = (pathname: string): pathname is keyof typeof operations => Object.hasOwn(operations, pathname);

const decodeOlder = Schema.decodeUnknownSync(Schema.Struct({ chat: Schema.String, before: Schema.NullOr(Schema.String), limit: Schema.Int }));

const decodeRenewal = Schema.decodeUnknownSync(Schema.Struct({ token: Schema.String }));

type Case<Tag extends Happening["_tag"]> = Extract<Happening, { readonly _tag: Tag }>;

export interface Service {
  readonly reach: (address: URL) => string;
  readonly play: (happening: Happening) => Effect.Effect<void>;
  readonly count: (path: string) => number;
  readonly calls: () => number;
  readonly lastWrite: () => Write | undefined;
  readonly atNamedAddress: () => number;
  readonly forARange: () => number;
  readonly openDownloads: () => number;
  readonly confirmations: () => number;
  readonly open: () => number;
}

const unreadable = () => new Response('{"id":', { headers: { "content-type": "application/json" } });

const digestOf = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const addressOf = (file: Case<"FileHeld"> | undefined) => (file === undefined ? undefined : `https://${file.host}.${file.outside === true ? "elsewhere" : "files.invented"}.example/${file.id}`);

const withoutLength = (part: Uint8Array) =>
  new ReadableStream<Uint8Array>({
    start: (controller) => {
      controller.enqueue(part);
      controller.close();
    },
  });

const fileAnswer = ({ content, version, sends, unstated, stalls }: Case<"FileHeld">, headers: Headers, stalling: (part: Uint8Array) => ReadableStream<Uint8Array>) => {
  const bytes = new TextEncoder().encode(content);
  const sent = sends === undefined ? bytes : Buffer.alloc(sends, bytes);
  const stated = { ...(unstated === true ? {} : { [sizeHeader]: String(bytes.byteLength) }), [digestHeader]: digestOf(bytes), ...(version === undefined ? {} : { etag: version }) };
  const from = version !== undefined && headers.get("if-range") === version ? Number(/^bytes=(\d+)-$/u.exec(headers.get("range") ?? "")?.[1] ?? 0) : 0;
  const body = (part: Uint8Array) => (unstated === true ? withoutLength(part) : part);
  if (from === 0) return new Response(stalls === true ? stalling(bytes.subarray(0, bytes.byteLength / 2)) : body(sent), { headers: stated });
  return from < bytes.byteLength ? new Response(body(sent.subarray(from)), { status: 206, headers: stated }) : new Response("", { status: 416 });
};

const placeOf = (happening: Happening) => ("place" in happening ? happening.place : undefined);

const isKnownOnlyWhenOnline = (happening: Happening) => placeOf(happening) === undefined;

export const startService = ({ token: firstToken = null, domain = inventedDomain }: { readonly token?: string | null; readonly domain?: string } = {}): Effect.Effect<Service, never, Scope.Scope> =>
  Effect.gen(function* () {
    let token: string | null = firstToken;
    let retired: string | null = null;
    let isExpired = false;
    let online = true;
    let isSilent = false;
    let numbering = "e1";
    let isUnlocked = false;
    let atNamedAddress = 0;
    let forARange = 0;
    let requests = 0;
    let stalled = 0;
    let confirmations = 0;
    const sockets = new Set<Bun.ServerWebSocket<undefined>>();
    let number = 0;
    let socket: Bun.ServerWebSocket<undefined> | undefined;
    let greeted = Promise.withResolvers<void>();
    let isGreeted = false;
    let asked: Case<"SecretAsked"> | undefined;
    let nextWrite: Case<"NextWrite"> = { _tag: "NextWrite", ends: "accepted" };
    let nextLookup: Case<"NextLookup">["ends"] | undefined;
    let renewal: Case<"TokenEnds"> | undefined;
    let renewalAsked = Promise.withResolvers<void>();
    let renewalAnswered = Promise.withResolvers<void>();
    let lastWrite: Write | undefined;
    const counts = new Map<string, number>();
    const taken = new Map<number, () => void>();
    const log: Array<{ readonly place: string; readonly happening: Happening }> = [];
    const missed: Array<Happening> = [];
    const chats = new Map<string, Case<"ChatSeen">>();
    const messages = new Map<string, Sent>();
    const held = new Map<string, Case<"HistoryHeld">>();
    const files = new Map<string, Case<"FileHeld">>();
    const uploads = new Map<string, Uint8Array>();
    const posts = new Map<string, Pick<Case<"NextWrite">, "at" | "hides" | "until"> & { readonly id: string; readonly chat: string }>();
    const answers = new Map<string, Schema.Json>();

    const push = (happening: Happening, again = false) => {
      number += 1;
      const mine = number;
      const done = new Promise<void>((resolve) => taken.set(mine, resolve));
      socket?.send(JSON.stringify({ number: mine, happening, ...(again ? { again } : {}) }));
      return done;
    };

    const welcome = (held: (typeof Hello.Type)["hello"]["after"]) => {
      const after = held === null || held.numbering !== numbering ? null : held.place;
      const from = after === null ? 0 : log.findIndex(({ place }) => place === after) + 1;
      if (after !== null && from === 0) void push({ _tag: "EventsMissed" });
      for (const { happening } of after === null ? [] : log.slice(from)) void push(happening, true);
      for (const happening of missed.splice(0)) void push(happening);
    };

    const uploaded = (upload: string) => uploads.get(upload) ?? new Uint8Array();

    const sentFile = ({ upload, name, contentType }: { readonly upload: string; readonly name: string; readonly contentType: string }) => {
      const bytes = uploaded(upload);
      return { name, contentType, size: bytes.byteLength, sha256: digestOf(bytes) };
    };

    const takePart = (query: URLSearchParams, part: Uint8Array) => {
      const [upload, from] = [query.get("upload") ?? "", Number(query.get("from"))];
      const before = uploaded(upload).subarray(0, from);
      if (before.byteLength !== from) return new Response("", { status: 409 });
      uploads.set(upload, Buffer.concat([before, part]));
      return Response.json({});
    };

    const write = (body: unknown, operation: Write["operation"]) => {
      const { key, chat, id: message, text, scope, files: named } = decodeWrite(body);
      lastWrite = { operation, chat, ...(message === undefined ? {} : { message }), ...(text === undefined ? {} : { text }), ...(scope === undefined ? {} : { scope }), ...(named === undefined ? {} : { files: named.map(sentFile) }) };
      const { ends, id, at, reference, hides, until } = nextWrite;
      const told = { ...(at === undefined ? {} : { at }), ...(hides === undefined ? {} : { hides }), ...(until === undefined ? {} : { until }) };
      if (operation === "post" && ["accepted", "lost", "cut", "held"].includes(ends)) posts.set(key, { chat, ...(id === undefined ? { id: `posted-${posts.size + 1}`, at: sentAt } : { id }), ...told });
      nextWrite = { _tag: "NextWrite", ends: "accepted" };
      if (ends === "refused") return new Response("", { status: 403 });
      if (ends === "paused") return new Response("", { status: 429, headers: { "retry-after": "30" } });
      if (ends === "lost") return unreadable();
      if (ends === "unavailable") return new Response("", { status: 502 });
      return Response.json({ ...told, ...(id === undefined ? {} : { id }), ...(reference === undefined ? {} : { reference }) });
    };

    const takeWrite = async (request: Request, operation: Write["operation"]) => {
      const body: unknown = await request.json();
      const isHeld = nextWrite.ends === "held";
      const answer = write(body, operation);
      if (isHeld) await dropped(request);
      return answer;
    };

    const lookedUp = (key: string | null) => {
      const ends = nextLookup;
      nextLookup = undefined;
      if (ends === "lost") return unreadable();
      return ends === "unavailable" ? new Response("", { status: 502 }) : Response.json(posts.get(key ?? "") ?? null);
    };

    const readable = ({ hides, text, ...sent }: Sent): Sent => {
      if (hides !== "pin") return { ...sent, ...(hides === undefined ? {} : { hides }), ...(text === undefined ? {} : { text }) };
      return isUnlocked && text !== undefined ? { ...sent, text } : { ...sent, hides: "key" };
    };

    const older = async (request: Request) => {
      const { chat, before, limit } = decodeOlder(await request.json());
      const history = held.get(chat);
      if (history === undefined) return new Response("", { status: 404 });
      if (history.later === true) return Response.json({ later: true });
      const newestFirst = history.messages;
      const from = before === null ? 0 : newestFirst.findIndex(({ id }) => id === before) + 1;
      const page = newestFirst.slice(from, from + limit);
      const more = from + page.length < newestFirst.length;
      return Response.json({ messages: page.map(readable), reached: page.at(-1)?.id ?? before, more, ...(history.starts === undefined || more ? {} : { starts: history.starts }) });
    };

    const renew = async (request: Request) => {
      const { token: given } = decodeRenewal(await request.json());
      if (renewal === undefined || given !== token) return new Response("", { status: 401 });
      const { next, answer } = renewal;
      renewal = undefined;
      renewalAsked.resolve();
      if (answer === "held") await dropped(request);
      if (answer === "held" || answer === "lost") return unreadable();
      retired = token;
      token = next;
      isExpired = false;
      if (answer === "kept") return unreadable();
      if (answer === "late") await renewalAnswered.promise;
      return Response.json({ token: next });
    };

    const stalling = (part: Uint8Array) =>
      new ReadableStream<Uint8Array>({
        start: (controller) => {
          stalled += 1;
          controller.enqueue(part);
        },
        cancel: () => void (stalled -= 1),
      });

    const found = (value: Schema.Json | undefined) => (value === undefined ? new Response("", { status: 404 }) : Response.json(value));

    const answer = async (request: Request, url: URL): Promise<Response> => {
      if (url.hostname !== new URL(callOrigin).hostname) {
        const file = [...files.values()].find((held) => addressOf(held) === `https://${url.host}${url.pathname}`);
        if (request.headers.has("range")) forARange += 1;
        return file === undefined ? new Response("", { status: 404 }) : fileAnswer(file, request.headers, stalling);
      }
      if (request.headers.get("authorization") !== token || (isExpired && url.pathname !== "/renew")) return new Response("", { status: 401 });
      switch (url.pathname) {
        case "/send":
        case "/edit":
        case "/delete":
          return takeWrite(request, operations[url.pathname]);
        case "/part":
          return takePart(url.searchParams, await request.bytes());
        case "/older":
          return older(request);
        case "/renew":
          return renew(request);
        case "/file":
          return found(addressOf(files.get(url.searchParams.get("id") ?? "")));
        case lookup:
          return lookedUp(url.searchParams.get("key"));
        case "/message":
          return found(messages.get(url.searchParams.get("id") ?? ""));
        case "/chat":
          return found(chats.get(url.searchParams.get("id") ?? ""));
        case "/ask":
          return found(answers.get(url.searchParams.get("operation") ?? ""));
        default:
          return new Response("", { status: 404 });
      }
    };

    const hello = ({ token: given, after, signsIn }: (typeof Hello.Type)["hello"]) => {
      if (isSilent) return;
      if (!signsIn && (given === null || given !== token || given === retired)) return void socket?.send(JSON.stringify({ number: 0, happening: { _tag: "SessionEnded", why: "signed_out" } }));
      socket?.send(JSON.stringify({ welcome: true, numbering }));
      welcome(after);
      isGreeted = true;
      greeted.resolve();
    };

    const hungUp = () => {
      socket = undefined;
      for (const done of taken.values()) done();
      if (isGreeted) greeted = Promise.withResolvers<void>();
      isGreeted = false;
    };

    const count = (pathname: string) => void counts.set(pathname, (counts.get(pathname) ?? 0) + 1);

    const cutting = yield* Effect.acquireRelease(
      Effect.promise(async () => {
        const listening = createServer((request) => {
          const parts: Array<Buffer> = [];
          request.on("data", (part: Buffer) => parts.push(part));
          request.on("end", () => {
            const { pathname } = new URL(request.url ?? "", callOrigin);
            count(pathname);
            if (pathname === lookup) nextLookup = undefined;
            if (isWrite(pathname)) write(JSON.parse(Buffer.concat(parts).toString("utf8")), operations[pathname]);
            request.socket.destroy();
          });
        });
        const ready = Promise.withResolvers<void>();
        listening.listen(0, "127.0.0.1", () => ready.resolve());
        await ready.promise;
        return listening;
      }),
      (listening) => Effect.sync(() => void listening.close()),
    );

    const cuttingPort = () => {
      const address = cutting.address();
      if (address === null || typeof address === "string") throw new Error("the invented service has no port for a cut connection");
      return address.port;
    };

    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          port: 0,
          hostname: "127.0.0.1",
          idleTimeout: 0,
          fetch: async (request, listening) => {
            const url = new URL(`https://${(request.headers.get("host") ?? "").replace(domain, inventedDomain)}${new URL(request.url).pathname}${new URL(request.url).search}`);
            count(url.pathname);
            if (url.pathname !== "/socket") {
              requests += 1;
              return answer(request, url).finally(() => (requests -= 1));
            }
            if (!online || request.headers.get(clientHeader) === null) return new Response("", { status: 503 });
            if (!listening.upgrade(request)) return new Response("", { status: 400 });
            if (`wss://${url.host}` !== socketOrigin) atNamedAddress += 1;
            return undefined;
          },
          websocket: {
            open: (opened) => {
              socket = opened;
              sockets.add(opened);
            },
            message: (_, text) => {
              const frame = decodeClient(JSON.parse(String(text)));
              if ("hello" in frame) return hello(frame.hello);
              if ("took" in frame) {
                confirmations += 1;
                return taken.get(frame.took)?.();
              }
              if (asked === undefined) return;
              if (frame.secrets[asked.secret] === asked.accepts) isUnlocked ||= asked.unlocks === true;
              else void push(asked);
            },
            close: (closed) => {
              sockets.delete(closed);
              if (socket === closed) hungUp();
            },
          },
        }),
      ),
      (listening) => Effect.promise(() => listening.stop(true)),
    );

    const remember = (happening: Happening) => {
      const place = placeOf(happening);
      if (place !== undefined) log.push({ place, happening });
      if (happening._tag === "MessageSent") messages.set(happening.message.id, happening.message);
      if (happening._tag === "ChatSeen") chats.set(happening.chat, happening);
    };

    const play = async (happening: Happening): Promise<void> => {
      remember(happening);
      switch (happening._tag) {
        case "HistoryHeld":
          return void held.set(happening.chat, happening);
        case "NextWrite":
          return void (nextWrite = happening);
        case "RenewalAnswered":
          return renewalAnswered.resolve();
        case "NextLookup":
          return void (nextLookup = happening.ends);
        case "FileHeld":
          return void files.set(happening.id, happening);
        case "AnswerHeld":
          return void answers.set(happening.operation, happening.answer);
        case "Renumbered":
          numbering = happening.numbering;
          return void log.splice(0);
        case "ConnectionLost":
          online = false;
          return void socket?.close();
        case "ConnectionSilent":
          isSilent = true;
          return;
        case "ConnectionBack":
          online = true;
          if (isSilent) for (const opened of sockets) opened.close();
          isSilent = false;
          return greeted.promise;
        default:
      }
      if (!online) return isKnownOnlyWhenOnline(happening) ? void missed.push(happening) : undefined;
      if (placeOf(happening) !== undefined && sockets.size === 0) return;
      if (happening._tag === "SecretAsked") asked = happening;
      if (happening._tag === "TokenEnds") [renewal, renewalAsked, renewalAnswered] = [happening, Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      if (happening._tag === "TokenEnds" && happening.unsaid === true) return void (isExpired = true);
      if (happening._tag === "SignedIn") token = happening.token;
      await greeted.promise;
      const taking = push(happening);
      if (happening._tag === "TokenEnds") await Promise.race([renewalAsked.promise.then(() => Bun.sleep(happening.answer === "given" ? Duration.toMillis(savingTime) : 0)), Bun.sleep(Duration.toMillis(renewalTime))]);
      if (happening._tag !== "TokenEnds" || (happening.answer !== "held" && happening.answer !== "late")) await taking;
      if (happening._tag !== "SessionEnded") return;
      const over = socket;
      hungUp();
      over?.close();
    };

    return {
      reach: ({ protocol, pathname, search }) => `${protocol === "wss:" ? "ws" : "http"}://127.0.0.1:${(nextWrite.ends === "cut" && isWrite(pathname)) || (nextLookup === "cut" && pathname === lookup) ? cuttingPort() : server.port}${pathname}${search}`,
      play: (happening) => Effect.promise(() => play(happening)),
      count: (path) => counts.get(path) ?? 0,
      calls: () => [...counts.values()].reduce((sum, count) => sum + count, 0),
      lastWrite: () => lastWrite,
      atNamedAddress: () => atNamedAddress,
      forARange: () => forARange,
      openDownloads: () => stalled,
      confirmations: () => confirmations,
      open: () => sockets.size + requests + stalled,
    };
  });
