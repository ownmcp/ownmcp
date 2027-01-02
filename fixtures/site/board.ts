import { Effect } from "effect";
import type { Changing } from "./changing.ts";
import type { Card, Entry } from "./entries.ts";
import { escaped } from "./reading.ts";
import type { AccountId, Said, State } from "./state.ts";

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

const personSections: Entry["sections"] = { overview: [], experience: [], education: [], skills: [], projects: [], languages: [], certifications: [] };
const companySections: Entry["sections"] = { about: [], posts: [], jobs: [], people: [] };

const openJobs = (before: readonly Card[] | undefined, id: string, name: string): readonly Card[] => {
  const links = [...(before?.[0]?.links ?? []), { kind: "jobs", id, name } as const];
  return [{ title: "Open jobs", lines: [`${links.length} open ${links.length === 1 ? "job" : "jobs"}`], links }];
};

export const makeBoard = ({ entries, converse }: Pick<State, "converse" | "entries">, { meet }: Pick<Changing, "meet">) => {
  const crossings = [...seededCrossings];
  const harbours = new Map(seededHarbours);
  const parcels = new Map(seededParcels);
  const saved: Readonly<Record<AccountId, Set<string>>> = { a: new Set(["4100000001", "4100000002"]), b: new Set(["4100000003"]), c: new Set() };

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

  return {
    add: (added: Added) => Effect.sync(() => put(added)),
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
    saved: (account: AccountId) => ({ jobs: [...saved[account]].map((id) => ({ id, name: known("jobs", id).name, headline: known("jobs", id).headline })) }),
  };
};

export type Board = ReturnType<typeof makeBoard>;
