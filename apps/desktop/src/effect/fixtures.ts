import type { InstalledApp } from "./apps.ts";
import type { Item } from "./inbox/fixture.ts";

const senders = ["Ada Park", "Bilal Osei", "Chen Wu", "Dana Ruiz", "Emil Novak", "Farah Haddad", "Gus Lind", "Hana Mori"];
const subjects = ["Invoice for November", "Draft agreement", "Meeting notes", "Release checklist", "Travel plan", "Design review", "Quarterly numbers", "Access request"];

const start = Date.UTC(2026, 11, 16, 9, 0);

const fixtureItems = (count: number): ReadonlyArray<Item> =>
  Array.from({ length: count }, (_, index) => ({
    id: `m${String(index + 1).padStart(4, "0")}`,
    sender: senders[index % senders.length] ?? "",
    subject: `${subjects[index % subjects.length] ?? ""} ${index + 1}`,
    preview: `Message ${index + 1} of the fixture inbox, written for the client gate.`,
    received: start - index * 7 * 60_000,
    unread: index % 3 === 0,
  }));

export const items: ReadonlyArray<Item> = fixtureItems(500);

export const apps: ReadonlyArray<InstalledApp> = [
  { id: "follow-ups", name: "Follow-ups", display: "window", summary: "Replies you still owe, sorted by age." },
  { id: "board", name: "Board", display: "full", summary: "Open threads as cards in three columns." },
];
