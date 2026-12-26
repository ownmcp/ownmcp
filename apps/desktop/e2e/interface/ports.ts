import { createServer } from "node:net";

const held = (port: number) =>
  new Promise<(() => Promise<void>) | null>((done) => {
    const server = createServer();
    server.once("error", () => done(null));
    server.listen({ port, host: "127.0.0.1" }, () => done(() => new Promise((closed) => void server.close(() => closed()))));
  });

const [first, last] = [20_000, 29_997];

export const claimedPorts = async () => {
  for (let guard = first; guard <= last; guard += 3) {
    const release = await held(guard);
    if (release === null) continue;
    const site = [await held(guard + 1), await held(guard + 2)];
    await Promise.all(site.map((free) => free?.()));
    if (!site.includes(null)) return { origin: guard + 1, release };
    await release();
  }
  throw new Error("No ports are free for the site of the tests.");
};
