import { describe, expect, setSystemTime, test } from "bun:test";
import { type Delivery, followLinks } from "$lib/links.ts";
import { type Rendered, renderCommits } from "./commits.ts";

const titles: Record<string, string> = { "/inbox": "Inbox", "/settings": "Settings", "/apps": "Apps" };

const shell = () => {
  let screen: Rendered = { location: "/inbox", visit: 0, arrivals: 0, heading: "Inbox", settled: true };
  let waiting: Array<() => void> = [];
  let target = "";
  let send: (delivery: Delivery) => void = () => undefined;
  const log: string[] = [];
  const commits = renderCommits(
    () => screen,
    (next) => void waiting.push(next),
  );
  const check = async (rounds = 20) => {
    for (let round = 0; round < rounds; round++) {
      const due = waiting;
      waiting = [];
      for (const next of due) next();
      await Promise.resolve();
    }
  };
  void followLinks(
    async (deliver) => {
      send = deliver;
    },
    {
      path: (url) => (url.startsWith("ownmcp://") && titles[`/${url.slice(9)}`] !== undefined ? `/${url.slice(9)}` : undefined),
      go: (path) => {
        target = path;
        commits.go(path, titles[path] ?? "");
      },
      committed: commits.committed,
      applied: async (_, number) => void log.push(`applied ${number}`),
      report: () => void log.push(`shown ${screen.location}`),
      pause: (resume) => queueMicrotask(resume),
    },
  );
  return {
    log,
    send: (...links: Array<readonly [number, string]>) => send([1, links]),
    move: (location: string, settled = true) => {
      screen = { location, visit: screen.visit + 1, arrivals: screen.arrivals + (location === screen.location ? 0 : 1), heading: titles[location] ?? "", settled };
    },
    render: async (location = target, settled = true) => {
      screen = { location, visit: screen.visit + 1, arrivals: screen.arrivals + (location === screen.location ? 0 : 1), heading: titles[location] ?? "", settled };
      await check();
    },
    check,
  };
};

describe("a shell link", () => {
  test("is acknowledged only after its destination rendered, however long the render takes", async () => {
    const app = shell();
    app.send([1, "ownmcp://settings"]);
    setSystemTime(new Date(Date.now() + 60_000));
    await app.check(1_000);
    setSystemTime();
    expect(app.log).toEqual([]);
    await app.render();
    expect(app.log).toEqual(["applied 1", "shown /settings"]);
  });

  test("that is rejected retires at once and reports the unchanged destination", async () => {
    const app = shell();
    app.send([1, "ownmcp://unknown/route"]);
    await app.check();
    expect(app.log).toEqual(["applied 1", "shown /inbox"]);
  });

  test("that is rejected behind a valid link waits for the valid link's render", async () => {
    const app = shell();
    app.send([1, "ownmcp://settings"]);
    app.send([1, "ownmcp://settings"], [2, "ownmcp://unknown/route"]);
    await app.check();
    expect(app.log).toEqual([]);
    await app.render();
    expect(app.log).toContain("applied 2");
    expect(app.log.indexOf("shown /settings")).toBeGreaterThan(-1);
    expect(app.log.filter((line) => line === "shown /inbox")).toEqual([]);
  });

  test("whose destination the user left before it settled is acknowledged on the page the user chose", async () => {
    const app = shell();
    app.send([1, "ownmcp://settings"]);
    await app.render("/settings", false);
    expect(app.log).toEqual([]);
    await app.render("/apps");
    expect(app.log).toEqual(["applied 1", "shown /apps"]);
  });

  test("whose destination the user left between two samples is acknowledged on the page the user chose", async () => {
    const app = shell();
    app.send([1, "ownmcp://settings"]);
    app.move("/settings", false);
    app.move("/apps");
    await app.check();
    expect(app.log).toEqual(["applied 1", "shown /apps"]);
  });

  test("whose destination the user left and returned to between two samples is acknowledged", async () => {
    const app = shell();
    app.send([1, "ownmcp://settings"]);
    app.move("/settings", false);
    app.move("/apps");
    app.move("/settings", false);
    await app.check();
    expect(app.log).toEqual(["applied 1", "shown /settings"]);
  });

  test("repeated while its destination still loads waits with the repeat for the settled page", async () => {
    const app = shell();
    app.send([1, "ownmcp://settings"]);
    await app.render("/settings", false);
    app.send([1, "ownmcp://settings"], [2, "ownmcp://settings"]);
    await app.render("/settings", false);
    expect(app.log).toEqual([]);
    await app.render("/settings");
    expect(app.log).toContain("applied 2");
    expect(app.log[0]).not.toBe("shown /settings");
  });

  test("whose destination a later link replaced is acknowledged after the later render", async () => {
    const app = shell();
    app.send([1, "ownmcp://settings"]);
    app.send([1, "ownmcp://settings"], [2, "ownmcp://apps"]);
    await app.check();
    expect(app.log).toEqual([]);
    await app.render("/apps");
    expect(app.log).toEqual(["applied 1", "shown /apps", "applied 2", "shown /apps"]);
  });
});

test("a page counts as opened by a person when no link opened it, also between a link and its render", () => {
  let screen: Rendered = { location: "/inbox", visit: 0, arrivals: 0, heading: "Inbox", settled: true };
  const commits = renderCommits(
    () => screen,
    () => undefined,
  );
  const arrive = (location: string) => {
    screen = { ...screen, location, visit: screen.visit + 1, arrivals: screen.arrivals + 1 };
    return commits.visited();
  };
  const seen = [commits.visited()];
  commits.go("/settings", "Settings");
  seen.push(commits.visited(), arrive("/settings"));
  commits.go("/settings", "Settings");
  seen.push(commits.visited(), arrive("/apps"), arrive("/inbox"));
  expect(seen).toEqual([0, 0, 0, 0, 1, 2]);
});
