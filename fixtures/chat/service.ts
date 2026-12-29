import { Effect, Schema, type Scope } from "effect";
import { Happening, type Sent } from "./happening.ts";

export const socketOrigin = "wss://chat.invented.example";

export const callOrigin = "https://chat.invented.example";

export const fileHosts = "https://*.files.invented.example";

export const clientHeader = "x-invented-client";

export const Pushed = Schema.Struct({ number: Schema.Int, happening: Happening, again: Schema.optionalKey(Schema.Literal(true)) });

export const Welcome = Schema.Struct({ welcome: Schema.Literal(true) });

export const Hello = Schema.Struct({ hello: Schema.Struct({ token: Schema.NullOr(Schema.String), after: Schema.NullOr(Schema.String), signsIn: Schema.Boolean }) });

const FromClient = Schema.Union([Hello, Schema.Struct({ took: Schema.Int }), Schema.Struct({ secrets: Schema.Record(Schema.String, Schema.String) })]);

const decodeClient = Schema.decodeUnknownSync(FromClient);

const decodeWrite = Schema.decodeUnknownSync(Schema.Struct({ key: Schema.String, chat: Schema.String }));

const decodeOlder = Schema.decodeUnknownSync(Schema.Struct({ chat: Schema.String, before: Schema.NullOr(Schema.String), limit: Schema.Int }));

const decodeRenewal = Schema.decodeUnknownSync(Schema.Struct({ token: Schema.String }));

type Case<Tag extends Happening["_tag"]> = Extract<Happening, { readonly _tag: Tag }>;

export interface Service {
  readonly reach: (address: URL) => string;
  readonly play: (happening: Happening) => Effect.Effect<void>;
  readonly count: (path: string) => number;
  readonly calls: () => number;
}

const unreadable = () => new Response('{"id":', { headers: { "content-type": "application/json" } });

const placeOf = (happening: Happening) => ("place" in happening ? happening.place : undefined);

const isKnownOnlyWhenOnline = (happening: Happening) => placeOf(happening) === undefined;

export const startService = ({ token: firstToken = null }: { readonly token?: string | null } = {}): Effect.Effect<Service, never, Scope.Scope> =>
  Effect.gen(function* () {
    let token: string | null = firstToken;
    let retired: string | null = null;
    let online = true;
    let number = 0;
    let socket: Bun.ServerWebSocket<undefined> | undefined;
    let greeted = Promise.withResolvers<void>();
    let asked: Case<"SecretAsked"> | undefined;
    let nextWrite: Case<"NextWrite"> = { _tag: "NextWrite", ends: "accepted" };
    let renewal: Case<"TokenEnds"> | undefined;
    const counts = new Map<string, number>();
    const taken = new Map<number, () => void>();
    const log: Array<{ readonly place: string; readonly happening: Happening }> = [];
    const missed: Array<Happening> = [];
    const chats = new Map<string, Case<"ChatSeen">>();
    const messages = new Map<string, Sent>();
    const held = new Map<string, Case<"HistoryHeld">>();
    const files = new Map<string, { readonly address: string; readonly content: string }>();
    const answers = new Map<string, Schema.Json>();

    const push = (happening: Happening, again = false) => {
      number += 1;
      const mine = number;
      const done = new Promise<void>((resolve) => taken.set(mine, resolve));
      socket?.send(JSON.stringify({ number: mine, happening, ...(again ? { again } : {}) }));
      return done;
    };

    const welcome = (after: string | null) => {
      const from = after === null ? 0 : log.findIndex(({ place }) => place === after) + 1;
      if (after !== null && from === 0) void push({ _tag: "EventsMissed" });
      for (const { happening } of after === null ? [] : log.slice(from)) void push(happening, true);
      for (const happening of missed.splice(0)) void push(happening);
    };

    const write = async (request: Request) => {
      decodeWrite(await request.json());
      const { ends, id, at, reference } = nextWrite;
      nextWrite = { _tag: "NextWrite", ends: "accepted" };
      if (ends === "refused") return new Response("", { status: 403 });
      if (ends === "paused") return new Response("", { status: 429, headers: { "retry-after": "30" } });
      if (ends === "lost") return unreadable();
      return Response.json({ ...(id === undefined ? {} : { id }), ...(at === undefined ? {} : { at }), ...(reference === undefined ? {} : { reference }) });
    };

    const older = async (request: Request) => {
      const { chat, before, limit } = decodeOlder(await request.json());
      const history = held.get(chat);
      if (history === undefined) return new Response("", { status: 404 });
      if (history.later === true) return Response.json({ later: true });
      const newestFirst = history.messages;
      const from = before === null ? 0 : newestFirst.findIndex(({ id }) => id === before) + 1;
      const page = newestFirst.slice(from, from + limit);
      return Response.json({ messages: page, reached: page.at(-1)?.id ?? before, more: from + page.length < newestFirst.length });
    };

    const renew = async (request: Request) => {
      const { token: given } = decodeRenewal(await request.json());
      if (renewal === undefined || given !== token) return new Response("", { status: 401 });
      const { next, answer } = renewal;
      renewal = undefined;
      if (answer === "lost") return unreadable();
      retired = token;
      token = next;
      return Response.json({ token: next });
    };

    const found = (value: Schema.Json | undefined) => (value === undefined ? new Response("", { status: 404 }) : Response.json(value));

    const answer = async (request: Request, url: URL): Promise<Response> => {
      if (url.hostname !== new URL(callOrigin).hostname) {
        const file = [...files.values()].find(({ address }) => address === `https://${url.host}${url.pathname}`);
        return file === undefined ? new Response("", { status: 404 }) : new Response(file.content);
      }
      if (request.headers.get("authorization") !== token) return new Response("", { status: 401 });
      switch (url.pathname) {
        case "/send":
        case "/edit":
        case "/delete":
          return write(request);
        case "/older":
          return older(request);
        case "/renew":
          return renew(request);
        case "/file":
          return found(files.get(url.searchParams.get("id") ?? "")?.address);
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
      if (!signsIn && (given === null || given !== token || given === retired)) return void socket?.send(JSON.stringify({ number: 0, happening: { _tag: "SessionEnded", why: "signed_out" } }));
      socket?.send(JSON.stringify({ welcome: true }));
      welcome(after);
      greeted.resolve();
    };

    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          port: 0,
          hostname: "127.0.0.1",
          fetch: async (request, listening) => {
            const url = new URL(`https://${request.headers.get("host") ?? ""}${new URL(request.url).pathname}${new URL(request.url).search}`);
            counts.set(url.pathname, (counts.get(url.pathname) ?? 0) + 1);
            if (url.pathname !== "/socket") return answer(request, url);
            if (!online || request.headers.get(clientHeader) === null) return new Response("", { status: 503 });
            return listening.upgrade(request) ? undefined : new Response("", { status: 400 });
          },
          websocket: {
            open: (opened) => {
              socket = opened;
            },
            message: (_, text) => {
              const frame = decodeClient(JSON.parse(String(text)));
              if ("hello" in frame) return hello(frame.hello);
              if ("took" in frame) return taken.get(frame.took)?.();
              if (asked !== undefined && frame.secrets[asked.secret] !== asked.accepts) void push(asked);
            },
            close: (closed) => {
              if (socket !== closed) return;
              socket = undefined;
              for (const done of taken.values()) done();
              greeted = Promise.withResolvers<void>();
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
        case "FileHeld":
          return void files.set(happening.id, { address: `https://${happening.host}.${happening.outside === true ? "elsewhere" : "files.invented"}.example/${happening.id}`, content: happening.content });
        case "AnswerHeld":
          return void answers.set(happening.operation, happening.answer);
        case "ConnectionLost":
          online = false;
          return void socket?.close();
        case "ConnectionBack":
          online = true;
          return greeted.promise;
        default:
      }
      if (!online) return isKnownOnlyWhenOnline(happening) ? void missed.push(happening) : undefined;
      if (happening._tag === "SecretAsked") asked = happening;
      if (happening._tag === "TokenEnds") renewal = happening;
      if (happening._tag === "SignedIn") token = happening.token;
      await greeted.promise;
      return push(happening);
    };

    return {
      reach: ({ protocol, pathname, search }) => `${protocol === "wss:" ? "ws" : "http"}://127.0.0.1:${server.port}${pathname}${search}`,
      play: (happening) => Effect.promise(() => play(happening)),
      count: (path) => counts.get(path) ?? 0,
      calls: () => [...counts.values()].reduce((sum, count) => sum + count, 0),
    };
  });
