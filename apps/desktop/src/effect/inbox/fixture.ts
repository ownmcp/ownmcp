export type Item = {
  readonly id: string;
  readonly sender: string;
  readonly subject: string;
  readonly preview: string;
  readonly received: number;
  readonly unread: boolean;
};

export type Change =
  | { readonly _tag: "Snapshot"; readonly revision: number; readonly items: ReadonlyArray<Item> }
  | { readonly _tag: "Upsert"; readonly revision: number; readonly item: Item }
  | { readonly _tag: "Revoked" };

export type Answer = "stored" | "lost" | "refused";

export type Written = { readonly _tag: "Stored"; readonly revision: number; readonly item: Item } | { readonly _tag: "Lost" } | { readonly _tag: "Refused" };

const senders = ["Ada Park", "Bilal Osei", "Chen Wu", "Dana Ruiz", "Emil Novak", "Farah Haddad", "Gus Lind", "Hana Mori"];
const subjects = ["Invoice for November", "Draft agreement", "Meeting notes", "Release checklist", "Travel plan", "Design review", "Quarterly numbers", "Access request"];

const start = Date.UTC(2026, 11, 16, 9, 0);

export const fixtureItems = (count: number): ReadonlyArray<Item> =>
  Array.from({ length: count }, (_, index) => ({
    id: `m${String(index + 1).padStart(4, "0")}`,
    sender: senders[index % senders.length] ?? "",
    subject: `${subjects[index % subjects.length] ?? ""} ${index + 1}`,
    preview: `Message ${index + 1} of the fixture inbox, written for the client gate.`,
    received: start - index * 7 * 60_000,
    unread: index % 3 === 0,
  }));

type Listener = (change: Change) => void;

export class FixtureFeed {
  private items: Map<string, Item>;
  private revision = 1;
  private readonly listeners = new Set<Listener>();
  private readonly revocationListeners = new Set<() => void>();
  private granted = true;
  private revocations = 0;
  answer: Answer = "stored";
  snapshots = 0;
  writes = 0;

  constructor(items: ReadonlyArray<Item>) {
    this.items = new Map(items.map((item) => [item.id, item]));
  }

  subscribe(listener: Listener): () => void {
    if (!this.granted) {
      queueMicrotask(() => listener({ _tag: "Revoked" }));
      return () => undefined;
    }
    this.listeners.add(listener);
    queueMicrotask(() => this.listeners.has(listener) && listener(this.snapshot()));
    return () => this.listeners.delete(listener);
  }

  snapshot(): Change {
    this.snapshots += 1;
    return { _tag: "Snapshot", revision: this.revision, items: [...this.items.values()] };
  }

  subscribers(): number {
    return this.listeners.size;
  }

  onRevoked(listener: () => void): () => void {
    this.revocationListeners.add(listener);
    return () => this.revocationListeners.delete(listener);
  }

  revocationCount(): number {
    return this.revocations;
  }

  hasGrant(): boolean {
    return this.granted;
  }

  upsert(item: Item, delivered = true): number {
    this.revision += 1;
    this.items.set(item.id, item);
    if (delivered) this.broadcast({ _tag: "Upsert", revision: this.revision, item });
    return this.revision;
  }

  revoke(): void {
    this.granted = false;
    this.revocations += 1;
    for (const listener of [...this.revocationListeners]) listener();
    this.broadcast({ _tag: "Revoked" });
  }

  grant(): void {
    this.granted = true;
  }

  write(id: string, unread: boolean): Promise<Written> {
    this.writes += 1;
    const item = this.items.get(id);
    if (item === undefined || !this.granted || this.answer === "refused") return Promise.resolve({ _tag: "Refused" });
    if (this.answer === "lost") return Promise.resolve({ _tag: "Lost" });
    const revision = this.upsert({ ...item, unread });
    return Promise.resolve({ _tag: "Stored", revision, item: { ...item, unread } });
  }

  item(id: string): Item | undefined {
    return this.items.get(id);
  }

  private broadcast(change: Change): void {
    for (const listener of [...this.listeners]) listener(change);
  }
}
