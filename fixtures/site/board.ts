import { Deferred, Effect, PubSub, Stream } from "effect";
import type { Order } from "./board-page.ts";
import type { Changing } from "./changing.ts";
import type { Card, Entry } from "./entries.ts";
import { written } from "./picture.ts";
import { escaped } from "./reading.ts";
import { type AccountId, accounts, type Said, type State } from "./state.ts";

interface Crossing {
  readonly from: string;
  readonly to: string;
  readonly day: string;
  readonly departs: string;
  readonly arrives: string;
  readonly ship: string;
}

interface Harbour {
  readonly name: string;
  readonly phone: string;
  readonly highTides: readonly string[];
}

interface Parcel {
  readonly place: string;
  readonly due: string;
}

type Named = { readonly id: string };

type Sections = Omit<Entry, "beside"> & Named;

export type Added =
  | ({ readonly kind: "crossing" } & Crossing)
  | { readonly kind: "conversation"; readonly account: AccountId; readonly peer: string; readonly messages: readonly Said[] }
  | ({ readonly kind: "person" } & Sections)
  | ({ readonly kind: "company" } & Sections)
  | { readonly kind: "job"; readonly id: string; readonly company: string; readonly name: string; readonly headline: string; readonly lines: readonly string[] }
  | ({ readonly kind: "harbour" } & Named & Harbour)
  | ({ readonly kind: "parcel" } & Named & Parcel)
  | { readonly kind: "saved"; readonly account: AccountId; readonly job: string };

const seededCrossings: readonly Crossing[] = [
  { from: "Port Hollin", to: "Skerry Bay", day: "4 November", departs: "07:15", arrives: "08:05", ship: "Gannet" },
  { from: "Port Hollin", to: "Gull Reach", day: "4 November", departs: "09:40", arrives: "11:10", ship: "Petrel" },
  { from: "Port Hollin", to: "Skerry Bay", day: "5 November", departs: "08:25", arrives: "09:15", ship: "Gannet" },
  { from: "Skerry Bay", to: "Port Hollin", day: "4 November", departs: "12:30", arrives: "13:20", ship: "Gannet" },
];

const seededHarbours: ReadonlyArray<readonly [string, Harbour]> = [
  ["port-hollin", { name: "Port Hollin", phone: "555 0110", highTides: ["03:52", "16:17"] }],
  ["skerry-bay", { name: "Skerry Bay", phone: "555 0123", highTides: ["04:31", "16:58"] }],
  ["gull-reach", { name: "Gull Reach", phone: "555 0168", highTides: ["05:06", "17:34"] }],
];

const seededParcels: ReadonlyArray<readonly [string, Parcel]> = [
  ["HX-2041", { place: "On the ferry to Skerry Bay", due: "5 November" }],
  ["HX-2042", { place: "In the shed at Port Hollin", due: "9 November" }],
];

export type SignOut = "reply" | "script" | "server";

export interface Press {
  readonly control: string;
  readonly row: string;
  readonly open: string;
}

export interface Comment {
  readonly account: AccountId;
  readonly text: string;
}

const signOf = ({ number, order }: Waiting) => `data: ${JSON.stringify({ number, order })}\n\n`;

interface Waiting {
  readonly number: number;
  readonly order: Order;
  readonly done: Deferred.Deferred<void>;
}

const personSections: Entry["sections"] = { overview: [], experience: [], education: [], skills: [], projects: [], languages: [], certifications: [] };
const companySections: Entry["sections"] = { about: [], posts: [], jobs: [], people: [] };

const openJobs = (before: readonly Card[] | undefined, id: string, name: string): readonly Card[] => {
  const links = [...(before?.[0]?.links ?? []), { kind: "jobs", id, name } as const];
  return [{ title: "Open jobs", lines: [`${links.length} open ${links.length === 1 ? "job" : "jobs"}`], links }];
};

export const makeBoard = (state: State, { meet }: Pick<Changing, "meet">) => Effect.gen(function* () {
  const { entries, converse, saved } = state;
  const crossings = [...seededCrossings];
  const harbours = new Map(seededHarbours);
  const parcels = new Map(seededParcels);
  const boards = new Map<string, AccountId>();
  const members = new Map<string, { readonly value: string; isBack: boolean }>();
  const comments: Comment[] = [];
  const switched = new Set<string>();
  const moves = { inList: false, atSend: false };
  const checked = new Set<AccountId>();
  const endingByReply = new Set<AccountId>();
  const waiting = new Map<number, Waiting>();
  const orders = yield* PubSub.unbounded<Waiting>();
  let [pier, ordered] = [4, 0];

  const known = (kind: "companies" | "jobs", id: string) => {
    const entry = entries[kind][id];
    if (entry === undefined) throw new Error(`The site has no ${id} among its ${kind}`);
    return entry;
  };

  const put = (added: Added) => {
    switch (added.kind) {
      case "crossing": {
        const { kind: _, ...crossing } = added;
        crossings.push(crossing);
        return;
      }
      case "conversation":
        converse(added.account, added.peer, added.messages);
        return;
      case "person": {
        const { id, name, headline, sections } = added;
        entries.people[id] = { name, headline, sections: { ...personSections, ...sections } };
        meet(id, name);
        return;
      }
      case "company": {
        const { id, name, headline, sections } = added;
        entries.companies[id] = { name, headline, sections: { ...companySections, ...sections } };
        return;
      }
      case "job": {
        const { id, company, name, headline, lines } = added;
        const employer = known("companies", company);
        entries.jobs[id] = { name, headline, sections: { overview: [{ title: "About the job", lines, links: [{ kind: "companies", id: company, name: employer.name }] }] } };
        entries.companies[company] = { ...employer, sections: { ...employer.sections, jobs: openJobs(employer.sections["jobs"], id, name) } };
        return;
      }
      case "harbour": {
        const { name, phone, highTides } = added;
        harbours.set(added.id, { name, phone, highTides });
        return;
      }
      case "parcel":
        parcels.set(added.id, { place: added.place, due: added.due });
        return;
      case "saved":
        known("jobs", added.job);
        saved[added.account].add(added.job);
    }
  };

  const order = (given: Order) =>
    Effect.gen(function* () {
      const next: Waiting = { number: (ordered += 1), order: given, done: yield* Deferred.make<void>() };
      waiting.set(next.number, next);
      yield* PubSub.publish(orders, next);
      yield* Deferred.await(next.done);
    });

  return {
    add: (added: Added) => Effect.sync(() => put(added)),
    directions: {
      setPier: (number: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9) => Effect.sync(() => void (pier = number)),
      checkPerson: (account: AccountId) => Effect.sync(() => void checked.add(account)),
      signOut: (account: AccountId, by: SignOut) => {
        if (by === "script") return order({ leave: true });
        return by === "server" ? state.endSessions(account) : Effect.sync(() => void endingByReply.add(account));
      },
      showConversation: (id: string) => order({ show: id }),
      switchAtSend: Effect.sync(() => void (moves.atSend = true)),
      loseFirstRow: Effect.sync(() => void (moves.inList = true)),
      sent: state.sent,
      comments: Effect.sync((): readonly Comment[] => [...comments]),
      reuseRow: Effect.suspend(() => order({ reuse: true })),
      presses: Effect.map(state.requests, (requests): readonly Press[] =>
        requests.flatMap(({ method, path, query }) => {
          const asked = new URLSearchParams(query);
          return method === "POST" && path === "/messages/pressed" ? [{ control: asked.get("control") ?? "", row: asked.get("row") ?? "", open: asked.get("open") ?? "" }] : [];
        }),
      ),
    },
    updates: Stream.unwrap(Effect.map(PubSub.subscribe(orders), (news) => Stream.concat(Stream.suspend(() => Stream.make(": begun\n\n", ...[...waiting.values()].map(signOf))), Stream.map(Stream.fromSubscription(news), signOf)))),
    done: (number: number) =>
      Effect.suspend(() => {
        const found = waiting.get(number);
        waiting.delete(number);
        return found === undefined ? Effect.void : Effect.asVoid(Deferred.succeed(found.done, undefined));
      }),
    movesFor: (session: string) => ({ losesRow: moves.inList, isSwitching: moves.atSend && !switched.has(session) }),
    passSwitch: (session: string) => void switched.add(session),
    people: (name: string) => ({ people: Object.entries(entries.people).flatMap(([id, person]) => (person.name.toLowerCase().includes(name.trim().toLowerCase()) ? [{ id, name: person.name, headline: person.headline }] : [])) }),
    comment: (account: AccountId, text: string) => void comments.push({ account, text }),
    commented: () => ({ comments: comments.map(({ account, text }) => ({ author: accounts[account], text })) }),
    isChecked: (account: AccountId) => checked.has(account),
    passCheck: (account: AccountId) => void checked.delete(account),
    endsByReply: (account: AccountId) => endingByReply.delete(account),
    member: (session: string, cookie: string | undefined) => {
      const member = members.get(session);
      if (member !== undefined && cookie === member.value) member.isBack = true;
      return { isGone: member?.isBack === true && cookie !== member.value, issue: () => {
        const value = member?.value ?? crypto.randomUUID();
        if (member === undefined) members.set(session, { value, isBack: false });
        return value;
      } };
    },
    hangBoard: (account: AccountId) => {
      const address = crypto.randomUUID();
      boards.set(address, account);
      return address;
    },
    boardAt: (address: string, account: AccountId) => {
      if (boards.get(address) !== account) return undefined;
      boards.delete(address);
      return written(["TODAY", "", `07:15 SKERRY BAY   PIER ${(pier % 9) + 1}`, `09:40 GULL REACH   PIER ${pier}`, `12:05 SKERRY BAY   PIER ${((pier + 3) % 9) + 1}`]);
    },
    places: () => ({ from: [...new Set(crossings.map(({ from }) => from))], days: [...new Set(crossings.map(({ day }) => day))] }),
    crossings: (from: string, day: string) => ({ crossings: crossings.filter((crossing) => crossing.from === from && crossing.day === day) }),
    harbours: () => ({ harbours: [...harbours].map(([id, { name }]) => ({ id, name })) }),
    harbour: (id: string) => {
      const harbour = harbours.get(id);
      return harbour && { id, name: harbour.name, phone: harbour.phone };
    },
    tides: () => `<h1>High tide today</h1><table>${[...harbours.values()].map(({ name, highTides }) => `<tr><th>${escaped(name)}</th>${highTides.map((time) => `<td>${escaped(time)}</td>`).join("")}</tr>`).join("")}</table>`,
    parcel: (id: string) => {
      const parcel = parcels.get(id);
      return parcel && { id, ...parcel };
    },
    savedJobs: (account: AccountId) => ({ jobs: [...saved[account]].map((id) => ({ id, name: known("jobs", id).name, headline: known("jobs", id).headline })) }),
  };
});

export type Board = Effect.Success<ReturnType<typeof makeBoard>>;
