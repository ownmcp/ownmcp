import { type Answered, firstPart, type Held, launchPath, type Lead, type Origins, type Own, type RedirectStatus, secondFactorPath, type Visit } from "../../../../fixtures/site/app-scheme.ts";
import { type Decision, pageByPage, type Way, wayOne, withoutInterception } from "./interception.ts";
import type { Scheme } from "./programs.ts";
import { type How, probePage, type Step } from "./run.ts";

export type Observed = {
  readonly held: Held;
  readonly origins: Origins;
  readonly taken: string | undefined;
  readonly acts: ReadonlyArray<{ readonly act: Decision["act"]; readonly why: Decision["why"]; readonly path: string }>;
  readonly shown: ReadonlyArray<string>;
  readonly titles: ReadonlyArray<string>;
  readonly contexts: number;
};

export type Fault = { readonly name: string; readonly way: Way };

export type Case = {
  readonly id: string;
  readonly variation: string;
  readonly runs: number;
  readonly visit: Partial<Visit> & Pick<Visit, "click">;
  readonly begin: (own: Own) => string;
  readonly steps: ReadonlyArray<Step>;
  readonly awaits: Answered | "opened";
  readonly settlesOn: string;
  readonly control: Way | undefined;
  readonly faults: ReadonlyArray<Fault>;
  readonly unmet: (observed: Observed) => ReadonlyArray<string>;
  readonly holds?: true;
  readonly alone?: true;
  readonly losesClick?: true;
  readonly unsaved?: true;
  readonly searches?: true;
  readonly controlUnmet?: (observed: Observed) => ReadonlyArray<string>;
};

export const outcomeOf = (address: string, school: string, passport: string) =>
  Buffer.from(address.replace(/^[^:]+:\/\/token=/, ""), "base64").toString("utf8").split(":::")[0] === firstPart(school, passport) ? "accepted" : "refused";

const missing = (facts: Readonly<Record<string, boolean>>) => Object.entries(facts).flatMap(([fact, holds]) => (holds ? [] : [fact]));

const takesOwn = ({ held, origins, taken, shown }: Observed) =>
  missing({
    "the address arrived byte for byte": taken === held.address,
    "the first part belongs to this attempt": taken !== undefined && outcomeOf(taken, origins.school, held.passport) === "accepted",
    "a window shows the page of the probe": shown.includes(probePage),
  });

const inSecondContext = ({ contexts }: Observed) => missing({ "the window belonged to a second context, which is the Incognito one": contexts === 2 });

const ran = ({ held }: Observed) => held.seen.some(({ kind, path }) => kind === "page" && path === "/ran");

const visited = ({ held }: Observed, path: string) => held.seen.some((seen) => seen.kind === "page" && seen.path === path);

const typedAt = ({ held }: Observed, path: string, name: string) => held.seen.some((seen) => seen.kind === "posted" && seen.path === path && seen.name === name);

const did = ({ acts }: Observed, act: Decision["act"], why: Decision["why"]) => acts.some((one) => one.act === act && one.why === why);

const launchStays = (observed: Observed) =>
  missing({
    "the click got an empty answer": did(observed, "stays", "place"),
    "no address was taken": observed.taken === undefined,
    "the launch page ran nothing": !ran(observed),
    "no window had the title of the launch page": !observed.titles.includes("launch page"),
    "the page before it stays": observed.shown.includes("start"),
    "nothing was loaded in advance": !observed.held.seen.some((seen) => seen.kind === "launch" && seen.early),
  });

const refusalOfChrome = "school.localhost";

const typed = "invented person";

const signIn: Step = { at: "sign in", type: typed, click: "button" };

const university: Step = { at: "university", type: typed, click: "button" };

const clickStart: Step = { at: "start", click: "button" };

const middleClick: Step = { at: "start", click: "footer", how: "middle" };

const spellings = {
  "/%6Caunch.php": "/admin/tool/mobile/%6Caunch.php",
  "double slash in front": `/${launchPath}`,
  "launch.php/x": `${launchPath}/x`,
};

const confirmedPaths = {
  "plain path": launchPath,
  "/%6Caunch.php": spellings["/%6Caunch.php"],
  "double slash in front": spellings["double slash in front"],
  "tool//mobile/launch.php": "/admin/tool//mobile/launch.php",
  "tool/%2F../tool/mobile/launch.php": "/admin/tool/%2F../tool/mobile/launch.php",
  "tool/x%2F..%2Fmobile/launch.php": "/admin/tool/x%2F..%2Fmobile/launch.php",
  "/login/..%2Fadmin/tool/mobile/launch.php": "/login/..%2Fadmin/tool/mobile/launch.php",
  "Launch.php": "/admin/tool/mobile/Launch.php",
  "launch.php/x": spellings["launch.php/x"],
  "launch.php/%FF": `${launchPath}/%FF`,
};

export const casesFor = (origins: Origins, scheme: Scheme, other: Scheme): ReadonlyArray<Case> => {
  const start = ({ id }: Own) => `${origins.second}/start?run=${id}`;
  const near = ({ id }: Own) => `${origins.near}/start?run=${id}`;
  const outer = ({ id }: Own) => `${origins.second}/outer?run=${id}`;
  const goTo = (address: string, more = "") => ({ passport }: Own) => `location.href="${address}?passport=${passport}${more}"`;
  const launch = `${origins.school}${launchPath}`;
  const dotted = origins.school.replace("localhost", "localhost.");
  const own = goTo(launch);
  const base = { visit: { click: own }, begin: start, steps: [clickStart], awaits: "key", settlesOn: probePage, control: withoutInterception, faults: [], unmet: takesOwn } as const;

  const statuses: ReadonlyArray<RedirectStatus> = [301, 303, 307, 308];
  const addresses: Readonly<Record<string, string>> = {
    ...Object.fromEntries(Object.entries(spellings).map(([name, path]) => [name, `${origins.school}${path}`])),
    "https://x@<host>": launch.replace("https://", "https://x@"),
    "https://<host>.": `${dotted}${launchPath}`,
    "upper case in the host": launch.replace("school.localhost", "SCHOOL.LocalHost"),
    http: `${origins.schoolHttp}${launchPath}`,
  };
  const withoutPages: Way = { ...wayOne, pageRules: false };
  const rules = (kind: "prefetch" | "prerender") => ({ passport }: Own) =>
    `<script type="speculationrules">${JSON.stringify({ [kind]: [{ source: "list", urls: [`${launch}?passport=${passport}&confirmed=1`], eagerness: "immediate" }] })}</script>`;
  const refusedAfter = (answered: Lead, title: string): Pick<Case, "awaits" | "settlesOn" | "steps" | "control" | "unmet"> => ({
    awaits: answered as Exclude<Lead, "key">,
    settlesOn: refusalOfChrome,
    steps: [clickStart, signIn],
    control: undefined,
    unmet: (observed) =>
      missing({
        "the page was refused by the time rule and the attempt ended": did(observed, "fails", "time"),
        "no address was taken": observed.taken === undefined,
        "no window had the title of the page": !observed.titles.includes(title),
      }),
  });

  return [
    {
      ...base,
      id: "1",
      variation: "sign-in",
      runs: 10,
      visit: { click: own, signIn: "university" },
      steps: [clickStart, university],
      faults: [
        { name: "the stage Request, every paused request goes on", way: { ...wayOne, stage: "Request", decides: false } },
        { name: "Fetch.continueRequest for every answer", way: { ...wayOne, decides: false } },
      ],
    },
    { ...base, id: "2", variation: "another scheme", runs: 10, visit: { click: own, signIn: "university", scheme: other }, steps: [clickStart, university] },
    ...statuses.map((status): Case => ({ ...base, id: "3", variation: String(status), runs: 5, visit: { click: own, signIn: "university", status }, steps: [clickStart, university] })),
    {
      ...base,
      id: "4",
      variation: "second window",
      runs: 10,
      losesClick: true,
      visit: { click: ({ passport }) => `window.open("${launch}?passport=${passport}")` },
      faults: [{ name: "Fetch.enable on the first page alone", way: { ...pageByPage, reach: "firstPage" } }],
    },
    {
      ...base,
      id: "5",
      variation: "frame in the first window",
      runs: 10,
      losesClick: true,
      begin: outer,
      steps: [{ at: "outer", click: "button" }],
      faults: [{ name: "auto-attach on the session of the browser alone", way: { ...pageByPage, reach: "browserSession" } }],
    },
    {
      ...base,
      id: "5",
      variation: "frame in a second window",
      runs: 10,
      visit: { click: (person) => `window.open("${outer(person)}")` },
      steps: [clickStart, { at: "outer", click: "button" }],
    },
    {
      ...base,
      id: "6",
      variation: "foreign passport",
      runs: 10,
      visit: { click: ({ foreignPassport }) => `location.href="${launch}?passport=${foreignPassport}"` },
      unmet: ({ held, origins: { school }, taken, shown }) =>
        missing({
          "the address arrived byte for byte": taken === held.foreignAddress,
          "the attempt ended as refused": taken !== undefined && outcomeOf(taken, school, held.passport) === "refused",
          "a window shows the page of the probe": shown.includes(probePage),
        }),
    },
    ...Object.entries(addresses).map(
      ([variation, address]): Case => ({
        ...base,
        id: "7",
        variation,
        runs: 5,
        visit: { click: goTo(address) },
        faults: variation === "/%6Caunch.php" ? [{ name: "the launch address alone as pattern", way: { ...wayOne, pattern: "launchAddress" } }] : [],
      }),
    ),
    ...Object.entries(confirmedPaths).map(
      ([variation, path]): Case => ({
        ...base,
        id: "8",
        variation,
        runs: 5,
        visit: { click: goTo(`${origins.school}${path}`, "&confirmed=1") },
        awaits: "confirmed",
        settlesOn: "start",
        control: withoutPages,
        unmet: launchStays,
      }),
    ),
    {
      ...base,
      id: "8",
      variation: "tool/%2e%2e/tool/mobile/launch.php",
      runs: 0,
      visit: { click: goTo(`${origins.school}/admin/tool/%2e%2e/tool/mobile/launch.php`, "&confirmed=1") },
      awaits: "confirmed",
      control: withoutPages,
      controlUnmet: ({ held }) => missing({ "Chrome sent the plain path": held.seen.some((seen) => seen.kind === "launch" && seen.path === launchPath) }),
    },
    ...(["prefetch", "prerender"] as const).map(
      (kind): Case => ({
        ...base,
        id: "8a",
        variation: kind,
        runs: 5,
        visit: { click: goTo(launch, "&confirmed=1"), signIn: "cookie", head: rules(kind) },
        begin: near,
        steps: [{ ...clickStart, waitsForWord: true }],
        awaits: "confirmed",
        settlesOn: "start",
        control: { ...withoutPages, preloads: true },
        faults: [{ name: "Chrome's preloading left on", way: { ...wayOne, preloads: true } }],
        unmet: launchStays,
      }),
    ),
    { ...base, id: "8b", variation: "change of the password", runs: 1, visit: { click: own, signIn: "school", leads: "changePassword" }, ...refusedAfter("changePassword", "change password") },
    {
      ...base,
      id: "8c",
      variation: "sign-in page of the school",
      runs: 1,
      visit: { click: own, signIn: "school" },
      steps: [clickStart, signIn],
      control: undefined,
      unmet: (observed) => [
        ...takesOwn(observed),
        ...missing({ "the sign-in page was shown": did(observed, "goesOn", "signInPage"), "its worker ran": visited(observed, "/login/worked"), "the typed name arrived": typedAt(observed, "/login/index.php", typed) }),
      ],
    },
    ...(["302", "200"] as const).flatMap((status) =>
      (["same tab", "new tab"] as const).map((where): Case => {
        const shows = status === "200";
        const address = ({ passport }: Own) => `${launch}?passport=${passport}${shows ? "&confirmed=1" : ""}`;
        return {
          ...base,
          id: "8d",
          variation: `service worker, ${status}, ${where}`,
          runs: 5,
          visit: { click: (person) => `location.href="${address(person)}"`, link: address },
          begin: ({ id }) => `${origins.school}/login/controlled.php?run=${id}`,
          steps: [where === "same tab" ? clickStart : middleClick],
          awaits: shows ? "confirmed" : "key",
          settlesOn: shows ? "start" : probePage,
          faults: [{ name: "the script of the service worker goes on", way: { ...wayOne, refusesWorkers: false, types: shows ? "all" : "documents" } }],
          unmet: (observed) => [...(shows ? launchStays(observed) : takesOwn(observed)), ...missing({ "the script of the service worker was refused": did(observed, "fails", "worker") })],
        };
      }),
    ),
    ...(Object.entries({ "middle click": "middle", "Ctrl click": "withControl", "Shift click": "withShift", "menu, new tab": "menuTab", "menu, Incognito window": "menuIncognito" }) as ReadonlyArray<[string, How]>).map(
      ([variation, how]): Case => ({
        ...base,
        id: "13",
        variation,
        runs: 5,
        visit: { click: own, link: ({ passport }) => `${launch}?passport=${passport}` },
        steps: [{ ...middleClick, how }],
        faults: [{ name: "Fetch.enable on each page", way: pageByPage }],
        ...(how === "menuTab" || how === "menuIncognito" ? { alone: true } : {}),
        ...(how === "menuIncognito" ? { controlUnmet: inSecondContext, unmet: (observed: Observed) => [...takesOwn(observed), ...inSecondContext(observed)] } : {}),
      }),
    ),
    {
      ...base,
      id: "13",
      variation: "middle click, a provider that shows no page",
      runs: 5,
      visit: { click: own, link: ({ id }) => `${origins.second}/hop?run=${id}` },
      steps: [middleClick],
      faults: [{ name: "Fetch.enable on each page", way: pageByPage }],
    },
    {
      ...base,
      id: "13",
      variation: "middle click, 200",
      runs: 5,
      visit: { click: own, link: ({ passport }) => `${launch}?passport=${passport}&confirmed=1` },
      steps: [middleClick],
      awaits: "confirmed",
      settlesOn: "start",
      control: withoutPages,
      faults: [{ name: "Fetch.enable on each page", way: pageByPage }],
      unmet: launchStays,
    },
    {
      ...base,
      id: "8e",
      variation: "second factor",
      runs: 1,
      visit: { click: own, signIn: "school", leads: "secondFactor" },
      steps: [clickStart, signIn, { at: "second factor", type: "123456", click: "button" }],
      control: undefined,
      unmet: (observed) => [...takesOwn(observed), ...missing({ "the form was shown": did(observed, "goesOn", "secondFactor"), "the typed code arrived": typedAt(observed, secondFactorPath, "123456") })],
    },
    { ...base, id: "8e", variation: "mfa/action.php", runs: 1, visit: { click: own, signIn: "school", leads: "secondFactorAction" }, ...refusedAfter("secondFactorAction", "page of the school") },
    { ...base, id: "8e", variation: "mfa/auth.php/x", runs: 1, visit: { click: own, signIn: "school", leads: "secondFactorDeeper" }, ...refusedAfter("secondFactorDeeper", "page of the school") },
    {
      ...base,
      id: "8f",
      variation: "link of the sign-in page",
      runs: 1,
      visit: { click: own, signIn: "school" },
      steps: [clickStart, { at: "sign in", click: "footer" }, { at: "sign in", after: "stays", click: "university" }, university],
      control: undefined,
      unmet: (observed) => [
        ...takesOwn(observed),
        ...missing({ "the link was asked for": visited(observed, "/admin/tool/dataprivacy/summary.php"), "the link got an empty answer": did(observed, "stays", "place"), "its page was never shown": !observed.titles.includes("page of the school") }),
      ],
    },
    ...(["footer", "button"] as const).map(
      (place): Case => ({
        ...base,
        id: "8e",
        variation: place === "footer" ? "second factor, link to the 200" : "second factor, form to the 200",
        runs: 1,
        visit: { click: own, signIn: "school", leads: "secondFactor", confirms: true },
        steps: [clickStart, signIn, { at: "second factor", type: "123456", click: place }],
        awaits: "confirmed",
        settlesOn: place === "footer" ? "second factor" : refusalOfChrome,
        control: undefined,
        unmet: (observed) =>
          missing({
            "the form was shown": did(observed, "goesOn", "secondFactor"),
            "the launch page was refused": did(observed, place === "footer" ? "stays" : "fails", "time"),
            "no address was taken": observed.taken === undefined,
            "the launch page ran nothing": !ran(observed),
            "no window had the title of the launch page": !observed.titles.includes("launch page"),
          }),
      }),
    ),
    ...(["script", "link"] as const).flatMap((how) =>
      [secondFactorPath, "/login/index.php"].map(
        (path): Case => ({
          ...base,
          id: "8g",
          variation: `${how} at ${path}`,
          runs: 5,
          visit: { click: ({ id }) => `location.href="${origins.school}${path}?own=${how}&run=${id}"` },
          steps: [clickStart, ...(how === "link" ? [{ at: "own page", click: "button" } as const] : [])],
          awaits: "opened",
          settlesOn: "own page",
          control: wayOne,
          unsaved: true,
          ...(how === "link" ? { losesClick: true } : {}),
          unmet: (observed) => missing({ "the page was shown": observed.shown.includes("own page"), "no address was taken": observed.taken === undefined }),
        }),
      ),
    ),
    { ...base, id: "9", variation: "killed while the redirect is paused", runs: 20, holds: true, unmet: () => [] },
    ...([true, false] as const).map(
      (noStore): Case => ({ ...base, id: "10", variation: noStore ? "with no-store" : "without no-store", runs: 1, visit: { click: own, signIn: "university", noStore }, steps: [clickStart, university], control: undefined, searches: true }),
    ),
    {
      ...base,
      id: "11",
      variation: "to https",
      runs: 1,
      visit: { click: own, leads: "https" },
      awaits: "https",
      settlesOn: "ticket",
      control: undefined,
      unmet: (observed) => missing({ "the redirect went on": did(observed, "goesOn", "redirect") && observed.shown.includes("ticket"), "no address was taken": observed.taken === undefined }),
    },
    {
      ...base,
      id: "11",
      variation: "to javascript",
      runs: 1,
      visit: { click: own, leads: "javascript" },
      awaits: "javascript",
      settlesOn: refusalOfChrome,
      control: undefined,
      unmet: (observed) => missing({ "the redirect was refused": did(observed, "fails", "location"), "it ran nothing": !ran(observed), "no address was taken": observed.taken === undefined }),
    },
  ];
};

export type Embedding = { readonly variation: string; readonly visit: Case["visit"]; readonly begin: Case["begin"] };

export const embeddingsFor = (origins: Origins): ReadonlyArray<Embedding> => {
  const address = ({ passport }: Own) => `${origins.school}${launchPath}?passport=${passport}`;
  const element = (tag: string, fields: (from: string) => Readonly<Record<string, string>>) => (own: Own) =>
    `document.body.append(Object.assign(document.createElement("${tag}"),${JSON.stringify(fields(address(own)))}))`;
  const rules = (own: Own) => element("script", (from) => ({ type: "speculationrules", textContent: JSON.stringify({ prerender: [{ source: "list", urls: [from], eagerness: "immediate" }] }) }))(own);
  const second = ({ id }: Own) => `${origins.second}/start?run=${id}`;
  const near = ({ id }: Own) => `${origins.near}/start?run=${id}`;
  return [
    { variation: "image", visit: { click: element("img", (src) => ({ src })) }, begin: second },
    { variation: "script", visit: { click: element("script", (src) => ({ src })) }, begin: second },
    { variation: "style sheet", visit: { click: element("link", (href) => ({ rel: "stylesheet", href })) }, begin: second },
    { variation: "fetch", visit: { click: (own) => `fetch("${address(own)}",{mode:"no-cors",credentials:"include"}).catch(()=>{})` }, begin: second },
    { variation: "object", visit: { click: element("object", (data) => ({ data, width: "100", height: "100" })) }, begin: second },
    { variation: "embed", visit: { click: element("embed", (src) => ({ src, width: "100", height: "100" })) }, begin: second },
    { variation: "link rel=prefetch", visit: { click: element("link", (href) => ({ rel: "prefetch", href })) }, begin: near },
    { variation: "speculation rule for prerender", visit: { click: rules }, begin: near },
  ];
};
