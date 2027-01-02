import type { IncomingMessage } from "node:http";
import { text as bodyOf } from "node:stream/consumers";
import { Effect, Option, Schema } from "effect";
import { Cookies, HttpServerResponse } from "effect/http";
import { entries } from "./entries.ts";
import { type AccountId, accounts, sessionCookie, type State } from "./state.ts";

export type Relation = "connected" | "follow_only" | "none" | "pending" | "received";

const company = { id: "company-1", company: { name: "Mosslight Ferries" } } as const;

interface Person {
  readonly id: string;
  readonly memberId: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly relation: Relation;
}

interface Thread {
  readonly id: string;
  readonly isGroup?: boolean;
  readonly title: string | null;
  readonly others: readonly string[];
  readonly isWithoutOwn?: boolean;
}

type Participant = { readonly id: string; readonly firstName: string; readonly lastName: string } | typeof company;

interface Invitation {
  readonly id: string;
  readonly from: string;
  readonly sharedSecret: string;
}

export interface Delivered {
  readonly id: string;
  readonly account: AccountId;
  readonly thread: string;
  readonly text: string;
  readonly originToken: string;
}

export const writes = ["accept", "archive", "dismiss", "invite", "reply", "save", "send"] as const;

export type Write = (typeof writes)[number];

export type Call = Write | "invitations" | "messages" | "person" | "thread";

export interface Turn {
  readonly call: Call;
  readonly answers: "broken" | "done" | "limited" | "lost" | "lost-and-repeated" | "refused" | "signed-out";
  readonly arrives?: "at-once" | "late" | "never";
  readonly holds?: { readonly name: string; readonly side: "after" | "before" };
  readonly as?: AccountId;
}

export interface CallCounts {
  readonly requests: number;
  readonly effects: number;
  readonly repeats: number;
}

export interface Changed {
  readonly messages: readonly Delivered[];
  readonly relations: Readonly<Record<string, Relation>>;
  readonly archived: readonly string[];
  readonly saved: Readonly<Record<AccountId, readonly string[]>>;
  readonly dismissed: readonly string[];
}

const relations: Readonly<Record<string, Relation>> = { "tamsin-vale": "connected", "bram-tollund": "none", "ilse-quandt": "follow_only", "rhea-lundqvale": "received", "corin-ashdown": "pending", "petra-wexholm": "received" };

const names = { ...Object.fromEntries(Object.entries(entries.people).map(([id, { name }]) => [id, name])), "corin-ashdown": "Corin Ashdown-Reyes", "petra-wexholm": "Petra Wexholm" };

const personOf = (id: string, name: string, number: number): Person => {
  const [firstName = "", ...rest] = name.split(" ");
  return { id, memberId: `member-${number}`, firstName, lastName: rest.join(" "), relation: relations[id] ?? "none" };
};

const seededPeople = () => new Map(Object.entries(names).map(([id, name], index) => [id, personOf(id, name, index + 1)]));

const seededThreads = (): Thread[] => [
  { id: "thread-1", isGroup: false, title: null, others: ["member-1"] },
  { id: "thread-2", isGroup: false, title: null, others: ["member-1"] },
  { id: "thread-3", isGroup: true, title: "Harbour regulars", others: ["member-1", "member-2", "member-3"] },
  { id: "thread-4", isGroup: false, title: null, others: ["member-2"] },
  { id: "thread-5", isGroup: true, title: null, others: ["member-1", "member-2"] },
  { id: "thread-6", isGroup: false, title: null, others: [company.id] },
  { id: "thread-7", title: null, others: ["member-3"] },
  { id: "thread-8", isGroup: false, title: null, others: ["member-1", "member-2"], isWithoutOwn: true },
];

const seededInvitations = (): readonly Invitation[] => [
  { id: "invitation-1", from: "member-4", sharedSecret: ["open", "sesame", "1"].join("-") },
  { id: "invitation-2", from: "member-6", sharedSecret: ["open", "sesame", "2"].join("-") },
];

const uncached = { "cache-control": "no-store" };

const json = (body: unknown, status = 200) => HttpServerResponse.jsonUnsafe(body, { status, headers: uncached });

const empty = (status: number) => HttpServerResponse.empty({ status, headers: uncached });

const failed = (status: number, error: string) => json({ error }, status);

const failures = {
  broken: () => failed(500, "internal"),
  limited: () => HttpServerResponse.setHeader(failed(429, "too-many-requests"), "retry-after", "2"),
  refused: () => failed(422, "refused"),
  "signed-out": () => failed(401, "signed-out"),
} as const;

type Answer = HttpServerResponse.HttpServerResponse;

type Outcome = { readonly response: Answer; readonly hasEffect: boolean };

const seen = (response: Answer): Outcome => ({ response, hasEffect: false });

const kept = (response: Answer) => ({ response: HttpServerResponse.toWeb(response), drop: false });

const bodyAs = <A>(schema: Schema.Codec<A>) => Schema.decodeUnknownOption(Schema.fromJsonString(schema));
const Trimmed = Schema.String.check(Schema.isPattern(/\S/u));
const sendIn = bodyAs(Schema.Struct({ to: Schema.String, text: Trimmed, originToken: Schema.NonEmptyString }));
const replyIn = bodyAs(Schema.Struct({ text: Trimmed, originToken: Schema.NonEmptyString }));
const inviteIn = bodyAs(Schema.Struct({ to: Schema.String, note: Schema.optionalKey(Schema.String) }));
const acceptIn = bodyAs(Schema.Struct({ sharedSecret: Schema.String }));
const savedIn = bodyAs(Schema.Struct({ saved: Schema.Boolean }));
const tokenIn = bodyAs(Schema.Struct({ originToken: Schema.String }));

const given = <A>(decoded: Option.Option<A>, use: (value: A) => Outcome): Outcome => (Option.isNone(decoded) ? seen(failed(400, "invalid-body")) : use(decoded.value));

interface Asked {
  readonly id: string;
  readonly query: URLSearchParams;
  readonly body: string;
}

type Apply = (account: AccountId, asked: Asked) => Outcome | undefined;

const callAt = (method: string, [kind = "", id = "", part = ""]: readonly string[]): Call | undefined =>
  new Map<string, Call>([
    ["GET people/:id", "person"],
    ["GET threads/:id", "thread"],
    ["GET threads/:id/messages", "messages"],
    ["GET invitations", "invitations"],
    ["POST messages", "send"],
    ["POST threads/:id/messages", "reply"],
    ["POST threads/:id/archive", "archive"],
    ["POST invitations", "invite"],
    ["POST invitations/:id/accept", "accept"],
    ["POST jobs/:id/saved", "save"],
    ["POST jobs/:id", "dismiss"],
  ]).get(`${method} ${[kind, id === "" ? "" : ":id", part].filter((name) => name !== "").join("/")}`);

const isWrite = (call: Call): call is Write => writes.some((write) => write === call);

const none: CallCounts = { requests: 0, effects: 0, repeats: 0 };

const swapped = <A extends { readonly id: string }>(one: A, other: A): readonly [A, A] => [{ ...other, id: one.id }, { ...one, id: other.id }];

export const makeChanging = (state: State) => {
  const people = seededPeople();
  const threads = new Map(seededThreads().map((thread) => [thread.id, thread]));
  const invitations = seededInvitations();
  const messages: Delivered[] = [];
  const marked = { archived: new Set<string>(), dismissed: new Set<string>() };
  const counts = new Map<Call, CallCounts>();
  const tokens = new Set<string>();
  const late: Array<() => void> = [];
  let turns: readonly Turn[] = [];
  let isDropping = false;

  const count = (call: Call, field: keyof CallCounts) => {
    const now = counts.get(call) ?? none;
    counts.set(call, { ...now, [field]: now[field] + 1 });
  };

  const personWith = (memberId: string) => [...people.values()].find((person) => person.memberId === memberId);

  const relate = ({ id }: Person, relation: Relation) => {
    const person = people.get(id);
    if (person !== undefined) people.set(id, { ...person, relation });
  };

  const mark = (ids: Set<string>, id: string, isSet: boolean, response: Answer): Outcome => {
    const hasEffect = ids.has(id) !== isSet;
    if (isSet) ids.add(id);
    else ids.delete(id);
    return { response, hasEffect };
  };

  const participant = (id: string): readonly Participant[] => {
    if (id === company.id) return [company];
    const person = personWith(id);
    return person === undefined ? [] : [{ id, firstName: person.firstName, lastName: person.lastName }];
  };

  const threadFor = (memberId: string) => {
    const known = [...threads.values()].find(({ isGroup, others, isWithoutOwn }) => isGroup === false && isWithoutOwn !== true && others.join() === memberId);
    const thread = known ?? { id: `thread-${threads.size + 1}`, isGroup: false, title: null, others: [memberId] };
    threads.set(thread.id, thread);
    return thread.id;
  };

  const deliver = (account: AccountId, thread: string, to: string | null, text: string, originToken: string): Outcome => {
    const known = isDropping ? messages.find((message) => message.originToken === originToken && message.thread === thread) : undefined;
    const message = known ?? { id: `message-${messages.length + 1}`, account, thread, text: text.trim(), originToken };
    if (known === undefined) {
      messages.push(message);
      marked.archived.delete(thread);
    }
    return { response: json({ id: message.id, originToken, to, thread }, 201), hasEffect: known === undefined };
  };

  const applies: Readonly<Record<Call, Apply>> = {
    person: (_, { id }) => {
      const person = people.get(id);
      return person === undefined ? undefined : seen(json(person));
    },
    thread: (account, { id }) => {
      const thread = threads.get(id);
      if (thread === undefined) return undefined;
      const { isGroup, title, others, isWithoutOwn } = thread;
      const own = isWithoutOwn === true ? [] : [{ id: state.idOf(account), firstName: accounts[account], lastName: "" }];
      return seen(json({ id, ...(isGroup === undefined ? {} : { isGroup }), title, participants: [...own, ...others.flatMap(participant)] }));
    },
    messages: (_, { id }) => (threads.has(id) ? seen(json({ items: messages.filter(({ thread }) => thread === id).map(({ id: own, account, text }) => ({ id: own, from: state.idOf(account), text })) })) : undefined),
    invitations: () => {
      const items = invitations.flatMap(({ id: invitationId, from, sharedSecret }) => {
        const person = personWith(from);
        return person?.relation === "received" ? [{ invitationId, sharedSecret, id: person.id, firstName: person.firstName, lastName: person.lastName }] : [];
      });
      return seen(json({ items }));
    },
    send: (account, { body }) => given(sendIn(body), ({ to, text, originToken }) => (personWith(to) === undefined ? seen(failures.refused()) : deliver(account, threadFor(to), to, text, originToken))),
    reply: (account, { id, body }) => {
      const thread = threads.get(id);
      if (thread === undefined) return undefined;
      const [to = null] = thread.isGroup === false ? thread.others : [];
      return given(replyIn(body), ({ text, originToken }) => deliver(account, id, to, text, originToken));
    },
    invite: (_, { body }) =>
      given(inviteIn(body), ({ to }) => {
        const person = personWith(to);
        if (person?.relation === "pending") return seen(json({ to }, 201));
        if (person?.relation !== "none") return seen(failures.refused());
        relate(person, "pending");
        return { response: json({ to }, 201), hasEffect: true };
      }),
    accept: (_, { id, body }) =>
      given(acceptIn(body), ({ sharedSecret }) => {
        const person = personWith(invitations.find((one) => one.id === id && one.sharedSecret === sharedSecret)?.from ?? "");
        if (person === undefined) return seen(failures.refused());
        relate(person, "connected");
        return { response: empty(200), hasEffect: person.relation !== "connected" };
      }),
    archive: (_, { id }) => (threads.has(id) ? mark(marked.archived, id, true, empty(200)) : undefined),
    save: (account, { id, body }) => (Object.hasOwn(state.entries.jobs, id) ? given(savedIn(body), ({ saved }) => mark(state.saved[account], id, saved, empty(204))) : undefined),
    dismiss: (_, { id, query }) => {
      const dismissed = new Map([["dismiss", true], ["undoDismiss", false]]).get(query.get("action") ?? "");
      if (dismissed === undefined || !Object.hasOwn(state.entries.jobs, id)) return undefined;
      return mark(marked.dismissed, id, dismissed, json({ included: [{ id: `posting-${id}`, title: state.entries.jobs[id]?.name }, { id: `state-${id}`, dismissed }, { id: "company-1" }] }));
    },
  };

  const turnFor = (call: Call): Turn => {
    const turn = turns.find((one) => one.call === call);
    if (turn?.answers !== "refused") turns = turns.filter((one) => one !== turn);
    return turn ?? { call, answers: "done" };
  };

  const answered = (call: Call, session: string | undefined, account: AccountId, asked: Asked) =>
    Effect.gen(function* () {
      const { answers, holds, as: taken, arrives = answers === "done" ? "at-once" : "never" } = turnFor(call);
      if (taken !== undefined) yield* state.move(session, taken);
      const apply = () => {
        const outcome = applies[call](taken ?? account, asked);
        if (outcome?.hasEffect) count(call, "effects");
        return outcome?.response ?? failed(404, "not-found");
      };
      if (holds?.side === "before") yield* state.stalls(holds.name);
      const done = arrives === "at-once" ? apply() : failures.refused();
      if (arrives === "late") late.push(apply);
      if (holds?.side === "after") yield* state.stalls(holds.name);
      if (answers === "lost") return { response: HttpServerResponse.toWeb(done), drop: "after-a-byte" } as const;
      if (answers === "lost-and-repeated") return { response: HttpServerResponse.toWeb(done), drop: true };
      return kept(answers === "done" ? done : failures[answers]());
    });

  const counted = (call: Call, body: string) => {
    count(call, "requests");
    const token = Option.getOrUndefined(tokenIn(body))?.originToken;
    if (token === undefined) return;
    if (tokens.has(token)) count(call, "repeats");
    tokens.add(token);
  };

  return {
    meet: (id: string, name: string) => void people.set(id, personOf(id, name, people.size + 1)),
    answer: (request: IncomingMessage, csrfHeader: string) =>
      Effect.gen(function* () {
        const { pathname, searchParams } = new URL(request.url ?? "/", "http://site.invalid");
        const path = pathname.split("/").slice(2);
        const call = callAt(request.method ?? "", path);
        if (call === undefined) return kept(failed(404, "not-found"));
        const body = yield* Effect.promise(() => bodyOf(request));
        counted(call, body);
        const session = Cookies.parseHeader(request.headers.cookie ?? "")[sessionCookie];
        const found = yield* state.session(session);
        if (Option.isNone(found)) return kept(failures["signed-out"]());
        if (isWrite(call) && request.headers[csrfHeader] !== found.value.csrf) return kept(failed(403, "csrf"));
        return yield* answered(call, session, found.value.account, { id: path[1] ?? "", query: searchParams, body });
      }),
    directions: {
      plan: (...next: readonly Turn[]) => Effect.sync(() => void (turns = [...turns, ...next])),
      arriveLate: Effect.sync(() => {
        for (const apply of late.splice(0)) apply();
      }),
      dropRepeats: Effect.sync(() => void (isDropping = true)),
      swapPeople: (one: string, other: string) =>
        Effect.sync(() => {
          const [first, second] = [people.get(one), people.get(other)];
          if (first !== undefined && second !== undefined) for (const person of swapped(first, second)) people.set(person.id, person);
        }),
      swapThreads: (one: string, other: string) =>
        Effect.sync(() => {
          const [first, second] = [threads.get(one), threads.get(other)];
          if (first !== undefined && second !== undefined) for (const thread of swapped(first, second)) threads.set(thread.id, thread);
        }),
      rename: (id: string, firstName: string, lastName: string) =>
        Effect.sync(() => {
          const person = people.get(id);
          if (person !== undefined) people.set(id, { ...person, firstName, lastName });
        }),
      counts: (call: Call) => Effect.sync(() => counts.get(call) ?? none),
      changed: Effect.sync(
        (): Changed => ({
          messages: [...messages],
          relations: Object.fromEntries([...people].map(([id, { relation }]) => [id, relation])),
          archived: [...marked.archived],
          saved: { a: [...state.saved.a], b: [...state.saved.b], c: [...state.saved.c] },
          dismissed: [...marked.dismissed],
        }),
      ),
    },
  };
};

export type Changing = ReturnType<typeof makeChanging>;
