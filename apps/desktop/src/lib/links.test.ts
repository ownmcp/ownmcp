import { describe, expect, test } from "bun:test";
import { type Delivery, followLinks, type Listen } from "./links.ts";

const shell = () => {
  let send: (delivery: Delivery) => void = () => undefined;
  let reply: () => void = () => undefined;
  const listen: Listen = (onDelivery) => {
    send = onDelivery;
    return new Promise<void>((resolve) => (reply = resolve));
  };
  return { listen, send: (delivery: Delivery) => send(delivery), reply: () => reply() };
};

const follow = (
  listen: Listen,
  { committed = () => Promise.resolve(), refuse = () => false }: { committed?: () => Promise<unknown>; refuse?: () => boolean } = {},
) => {
  const seen: string[] = [];
  const paused: (() => void)[] = [];
  const following = followLinks(listen, {
    path: (url) => (url.startsWith("ownmcp://integration/") ? url.slice("ownmcp:/".length) : undefined),
    go: (path, replace) => {
      if (refuse()) {
        seen.push(`refused ${path}`);
        throw new DOMException("Attempt to use history.pushState() more than 100 times per 10 seconds", "SecurityError");
      }
      seen.push(`${replace ? "replace" : "push"} ${path}`);
    },
    committed: () => committed().then(() => seen.push("committed")),
    applied: (subscription, number) => {
      seen.push(`applied ${subscription}:${number}`);
      return Promise.resolve();
    },
    report: () => seen.push("report"),
    pause: (resume) => paused.push(resume),
  });
  const resume = () => paused.splice(0).forEach((run) => run());
  return { seen, following, resume };
};

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("links from the shell", () => {
  test("a newer link that arrives while the reply of the links call is held back is the route that stays", async () => {
    const desktop = shell();
    const { seen, following, resume } = follow(desktop.listen);
    desktop.send([1, [[1, "ownmcp://integration/github"]]]);
    await settled();
    desktop.send([1, [[2, "ownmcp://integration/linear"]]]);
    desktop.reply();
    await following;
    resume();
    await settled();
    expect(seen).toEqual([
      "replace /integration/github",
      "committed",
      "applied 1:1",
      "report",
      "push /integration/linear",
      "committed",
      "applied 1:2",
      "report",
    ]);
  });

  test("of the earlier links only the latest replaces the starting route, and the highest number is acknowledged for its subscription", async () => {
    const desktop = shell();
    const { seen } = follow(desktop.listen);
    desktop.send([
      3,
      [
        [1, "ownmcp://integration/github"],
        [2, "ownmcp://integration/linear"],
      ],
    ]);
    await settled();
    expect(seen).toEqual(["replace /integration/linear", "committed", "applied 3:2", "report"]);
  });

  test("links that arrive before the next navigation may start become one navigation to the latest and one acknowledgement of the highest number", async () => {
    const desktop = shell();
    const { seen, resume } = follow(desktop.listen);
    desktop.send([1, [[1, "ownmcp://integration/github"]]]);
    await settled();
    desktop.send([1, [[2, "ownmcp://integration/linear"]]]);
    desktop.send([1, [[3, "ownmcp://integration/notion"]]]);
    await settled();
    expect(seen).toEqual(["replace /integration/github", "committed", "applied 1:1", "report"]);
    resume();
    await settled();
    expect(seen.slice(4)).toEqual(["push /integration/notion", "committed", "applied 1:3", "report"]);
  });

  test("a latest link without a route keeps the earlier destination and is acknowledged with it", async () => {
    const desktop = shell();
    const { seen } = follow(desktop.listen);
    desktop.send([
      1,
      [
        [1, "ownmcp://integration/github"],
        [2, "ownmcp://unknown/route"],
      ],
    ]);
    await settled();
    expect(seen).toEqual(["replace /integration/github", "committed", "applied 1:2", "report"]);
  });

  test("a navigation that the history refuses is tried again after the pause, and the links are acknowledged only once it succeeds", async () => {
    const desktop = shell();
    let refusing = true;
    const { seen, resume } = follow(desktop.listen, { refuse: () => refusing });
    desktop.send([1, [[1, "ownmcp://integration/github"]]]);
    await settled();
    desktop.send([1, [[2, "ownmcp://integration/linear"]]]);
    resume();
    await settled();
    expect(seen).toEqual(["refused /integration/github", "refused /integration/linear"]);
    refusing = false;
    resume();
    await settled();
    expect(seen.slice(2)).toEqual(["replace /integration/linear", "committed", "applied 1:2", "report"]);
  });

  test("the acknowledgement waits until the view committed the destination", async () => {
    const desktop = shell();
    let commit: () => void = () => undefined;
    const { seen } = follow(desktop.listen, { committed: () => new Promise<void>((resolve) => (commit = resolve)) });
    desktop.send([1, [[1, "ownmcp://integration/github"]]]);
    await settled();
    expect(seen).toEqual(["replace /integration/github"]);
    commit();
    await settled();
    expect(seen).toEqual(["replace /integration/github", "committed", "applied 1:1", "report"]);
  });

  test("a link whose number was applied already is not opened twice", async () => {
    const desktop = shell();
    const { seen, resume } = follow(desktop.listen);
    desktop.send([1, [[1, "ownmcp://integration/github"]]]);
    await settled();
    resume();
    desktop.send([
      1,
      [
        [1, "ownmcp://integration/github"],
        [2, "ownmcp://integration/linear"],
      ],
    ]);
    await settled();
    expect(seen).toEqual([
      "replace /integration/github",
      "committed",
      "applied 1:1",
      "report",
      "push /integration/linear",
      "committed",
      "applied 1:2",
      "report",
    ]);
  });

  test("a start without links reports the starting view once", async () => {
    const desktop = shell();
    const { seen, following } = follow(desktop.listen);
    desktop.send([1, []]);
    desktop.reply();
    await following;
    expect(seen).toEqual(["report"]);
  });

  test("a link after a start without links adds a history entry instead of replacing the starting view", async () => {
    const desktop = shell();
    const { seen } = follow(desktop.listen);
    desktop.send([1, []]);
    desktop.send([1, [[1, "ownmcp://integration/github"]]]);
    await settled();
    expect(seen).toEqual(["report", "push /integration/github", "committed", "applied 1:1", "report"]);
  });

  test("a link after a first delivery without a route adds a history entry", async () => {
    const desktop = shell();
    const { seen } = follow(desktop.listen);
    desktop.send([1, [[1, "ownmcp://unknown/route"]]]);
    await settled();
    desktop.send([1, [[2, "ownmcp://integration/github"]]]);
    await settled();
    expect(seen).toEqual(["committed", "applied 1:1", "report", "push /integration/github", "committed", "applied 1:2", "report"]);
  });

  test("a tray place that is the latest entry of a delivery is its destination and is acknowledged with the links", async () => {
    const desktop = shell();
    const { seen, following } = follow(desktop.listen);
    desktop.send([1, [[1, "ownmcp://integration/github"], [2, { place: "default" }], [3, { place: "settings" }]]]);
    desktop.reply();
    await following;
    await settled();
    expect(seen).toEqual(["replace /settings", "committed", "applied 1:3", "report"]);
  });

  test("a place delivered first replaces the starting view", async () => {
    const desktop = shell();
    const { seen, following } = follow(desktop.listen);
    desktop.send([1, [[1, { place: "settings" }]]]);
    desktop.reply();
    await following;
    await settled();
    expect(seen).toEqual(["replace /settings", "committed", "applied 1:1", "report"]);
  });
});
