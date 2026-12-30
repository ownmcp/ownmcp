export type Memory = {
  readonly read: () => Promise<ReadonlyArray<number>>;
  readonly write: (marks: ReadonlyArray<number>) => Promise<void>;
};

const [store, key] = ["ownTabs", "marks"];

const settled = <A>(asked: IDBRequest<A>) =>
  new Promise<A>((resolve, reject) => {
    asked.onsuccess = () => resolve(asked.result);
    asked.onerror = () => reject(asked.error);
  });

export const openMemory = (): Memory => {
  const asked = indexedDB.open("companion", 1);
  asked.onupgradeneeded = () => void asked.result.createObjectStore(store);
  const opened = settled(asked);
  opened.catch(() => undefined);
  return {
    read: async () => {
      const kept: unknown = await settled((await opened).transaction(store).objectStore(store).get(key));
      return Array.isArray(kept) ? kept.filter((mark) => typeof mark === "number") : [];
    },
    write: async (marks) => void (await settled((await opened).transaction(store, "readwrite").objectStore(store).put(marks, key))),
  };
};
