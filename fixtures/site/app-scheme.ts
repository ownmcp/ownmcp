import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createSecureServer } from "node:https";
import type { AddressInfo, Server } from "node:net";
import path from "node:path";
import { text } from "node:stream/consumers";

export const launchPath = "/admin/tool/mobile/launch.php";
export const secondFactorPath = "/admin/tool/mfa/auth.php";

export const places = { field: { x: 100, y: 40 }, button: { x: 100, y: 140 }, footer: { x: 100, y: 240 }, university: { x: 100, y: 340 } } as const;

export type Place = keyof typeof places;

export type RedirectStatus = 301 | 302 | 303 | 307 | 308;

export type Lead = "key" | "https" | "javascript" | "secondFactor" | "secondFactorAction" | "secondFactorDeeper" | "changePassword";

export type Own = { readonly id: string; readonly passport: string; readonly foreignPassport: string };

export type Visit = {
  readonly scheme: string;
  readonly status: RedirectStatus;
  readonly signIn: "done" | "cookie" | "university" | "school";
  readonly leads: Lead;
  readonly noStore: boolean;
  readonly confirms: boolean;
  readonly click: (own: Own) => string;
  readonly link: (own: Own) => string;
  readonly head: (own: Own) => string;
};

export type Answered = "key" | "confirmed" | "signIn" | Exclude<Lead, "key">;

export type Seen =
  | { readonly kind: "launch"; readonly at: number; readonly path: string; readonly answered: Answered; readonly status: number; readonly early: boolean }
  | { readonly kind: "posted"; readonly at: number; readonly path: string; readonly name: string }
  | { readonly kind: "page"; readonly at: number; readonly path: string };

export type Origins = { readonly school: string; readonly schoolHttp: string; readonly second: string; readonly near: string; readonly third: string };

export type Held = Own & {
  readonly address: string;
  readonly foreignAddress: string;
  readonly ticket: string;
  readonly seen: ReadonlyArray<Seen>;
};

export type AppSchemeSite = {
  readonly origins: Origins;
  readonly certificateHash: string;
  readonly visit: (visit: Visit) => Held;
  readonly stop: () => Promise<void>;
};

type State = Omit<Held, "seen"> & { readonly visit: Visit; readonly seen: Array<Seen>; signedIn: boolean; secondFactorDone: boolean };

export const servedPath = (raw: string) => {
  const decoded = raw.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
  const kept: Array<string> = [];
  for (const segment of decoded.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") kept.pop();
    else kept.push(segment);
  }
  return `/${kept.join("/")}`.toLowerCase();
};

const servesLaunch = (served: string) => served === launchPath || served.startsWith(`${launchPath}/`);

export const firstPart = (school: string, passport: string) => createHash("md5").update(`${school}${passport}`).digest("hex");

const tokenFor = (school: string, passport: string, id: string) => {
  const parts = `${firstPart(school, passport)}:::invented-${id}???>>>:::private`;
  return Buffer.from(parts.padEnd(parts.length + ((4 - (parts.length % 3)) % 3), "~")).toString("base64");
};

const certificateIn = async (directory: string) => {
  mkdirSync(directory, { recursive: true });
  const [key, certificate] = [path.join(directory, "key.pem"), path.join(directory, "certificate.pem")];
  const made = Bun.spawn(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=school.localhost", "-keyout", key, "-out", certificate], { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  const [failure, code] = await Promise.all([made.stderr.text(), made.exited]);
  if (code !== 0) throw new Error(`openssl made no certificate: ${failure}`);
  const cert = readFileSync(certificate);
  const hash = createHash("sha256").update(new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" })).digest("base64");
  return { key: readFileSync(key), cert, hash };
};

const at = (place: Place) => `position:absolute;left:0;top:${places[place].y - 30}px;width:300px;height:60px`;

const page = (title: string, body: string, head = "") => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>${head}</head><body style="margin:0">${body}</body></html>`;

const button = (script: string) => page("", `<button id="go" style="${at("button")}">go</button><script>document.getElementById("go").onclick=()=>{${script}}</script>`);

const linkTo = (address: string) => (address === "" ? "" : `<a href="${address}" style="${at("footer")}">sign in with the university</a>`);

const form = (title: string, more = "") => page(title, `<form method="post"><input name="name" autocomplete="off" style="${at("field")}"><button style="${at("button")}">send</button></form>${more}`);

const titled = (html: string, title: string, head = "") => html.replace("<title></title>", `<title>${title}</title>${head}`);

const beacons = new Set(["/ran", "/opened"]);

const ownAddress = (state: Own & { readonly visit: Visit }) => `${state.visit.scheme}://x?run=${state.id}`;

const opensByItself = (state: State, how: string) => {
  const tells = `navigator.sendBeacon("/opened?run=${state.id}")`;
  const link = `<a href="${ownAddress(state)}" onclick='${how === "link" ? tells : ""}' style="${at("button")}">open</a>`;
  return page("own page", `${link}${how === "script" ? `<script>${tells};location.href="${ownAddress(state)}"</script>` : ""}`);
};

const passThrough = `self.addEventListener("install",()=>self.skipWaiting());self.addEventListener("activate",(event)=>event.waitUntil(clients.claim()));self.addEventListener("fetch",(event)=>event.respondWith(fetch(event.request)));`;

const listening = (server: Server) =>
  new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });

const html = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" };
const script = { "content-type": "text/javascript", "cache-control": "no-store" };

export const serveAppScheme = async (directory: string): Promise<AppSchemeSite> => {
  const { hash, ...tls } = await certificateIn(directory);
  const states = new Map<string, State>();

  const stateOf = (url: URL) => states.get((url.searchParams.get("passport") ?? url.searchParams.get("run") ?? "").slice(0, 16));

  const launchAddress = (state: State) => `${origins.school}${launchPath}?passport=${state.passport}${state.visit.confirms && state.secondFactorDone ? "&confirmed=1" : ""}`;

  const answerOf = (state: State, url: URL, cookies: string): { readonly answered: Answered; readonly location?: string } => {
    const { visit, id } = state;
    const signedIn = visit.signIn === "done" || state.signedIn || (visit.signIn === "cookie" && cookies.includes(`MoodleSession=${id}`));
    if (!signedIn) return { answered: "signIn", location: visit.signIn === "university" ? `${origins.second}/university?run=${id}` : `/login/index.php?run=${id}` };
    if (visit.leads === "https") return { answered: "https", location: `${origins.second}/ticket?ticket=${state.ticket}` };
    if (visit.leads === "javascript") return { answered: "javascript", location: `javascript:navigator.sendBeacon("${origins.school}/ran?run=${id}")` };
    if (visit.leads === "changePassword") return { answered: "changePassword", location: `/login/change_password.php?run=${id}` };
    if (visit.leads === "secondFactor" && !state.secondFactorDone && url.searchParams.get("confirmed") !== "1") return { answered: "secondFactor", location: `${origins.school}${secondFactorPath}?run=${id}` };
    if (visit.leads === "secondFactorAction") return { answered: "secondFactorAction", location: `${origins.school}/admin/tool/mfa/action.php?run=${id}` };
    if (visit.leads === "secondFactorDeeper") return { answered: "secondFactorDeeper", location: `${origins.school}${secondFactorPath}/x?run=${id}` };
    if (url.searchParams.get("confirmed") === "1") return { answered: "confirmed" };
    return { answered: "key", location: url.searchParams.get("passport") === state.foreignPassport ? state.foreignAddress : state.address };
  };

  const launch = (state: State, url: URL, raw: string, request: IncomingMessage, response: ServerResponse) => {
    const { answered, location } = answerOf(state, url, request.headers.cookie ?? "");
    const status = answered === "confirmed" ? 200 : answered === "key" ? state.visit.status : 302;
    state.seen.push({ kind: "launch", at: Date.now(), path: raw, answered, status, early: /prefetch|prerender/.test(String(request.headers["sec-purpose"] ?? "")) });
    if (location !== undefined) return response.writeHead(status, { location, ...(state.visit.noStore ? { "cache-control": "no-store" } : {}) }).end();
    const body = `<a id="launchapp" href="${state.address}">open</a><script>navigator.sendBeacon("/ran?run=${state.id}");document.getElementById("launchapp").click()</script>`;
    return response.writeHead(200, { ...html, "cache-control": "private, max-age=600", "supports-loading-mode": "credentialed-prerender" }).end(page("launch page", body));
  };

  const posted = async (state: State, raw: string, request: IncomingMessage) => {
    state.seen.push({ kind: "posted", at: Date.now(), path: raw, name: new URLSearchParams(await text(request)).get("name") ?? "" });
  };

  const school = async (request: IncomingMessage, response: ServerResponse) => {
    const target = request.url ?? "/";
    const raw = target.replace(/\?.*$/s, "");
    const url = new URL(`http://school.localhost/${target.slice(raw.length)}`);
    const served = servedPath(raw);
    const state = stateOf(url);
    if (served === "/sw.js") return response.writeHead(200, script).end(passThrough);
    if (state === undefined) return response.writeHead(404, html).end(page("no run", ""));
    if (servesLaunch(served)) return launch(state, url, raw, request, response);
    const { id } = state;
    if (request.method === "POST" && !beacons.has(served)) {
      await posted(state, raw, request);
      if (served === secondFactorPath) state.secondFactorDone = true;
      else state.signedIn = true;
      return response.writeHead(served === secondFactorPath ? 302 : 303, { location: launchAddress(state) }).end();
    }
    state.seen.push({ kind: "page", at: Date.now(), path: raw });
    const own = url.searchParams.get("own");
    if (own !== null) return response.writeHead(200, html).end(opensByItself(state, own));
    if (served === "/login/index.php") {
      const more = `<a href="/admin/tool/dataprivacy/summary.php?run=${id}" style="${at("footer")}">Data retention summary</a><a href="${origins.second}/university?run=${id}" style="${at("university")}">University</a><script>new Worker("/login/worker.js?run=${id}")</script>`;
      return response.writeHead(200, html).end(form("sign in", more));
    }
    if (served === "/login/worker.js") return response.writeHead(200, script).end(`fetch("/login/worked?run=${id}")`);
    if (served === "/login/controlled.php") {
      const wait = `let refused=false;navigator.serviceWorker.register("/sw.js",{scope:"/"}).catch(()=>{refused=true});const wait=setInterval(()=>{if(refused||navigator.serviceWorker.controller){clearInterval(wait);location.href="${origins.second}/start?run=${id}"}},100)`;
      return response.writeHead(200, html).end(page("service worker", `<script>${wait}</script>`));
    }
    if (served === "/login/change_password.php") return response.writeHead(200, html).end(form("change password"));
    if (served === secondFactorPath) return response.writeHead(200, html).end(form("second factor", `<a href="${origins.school}${launchPath}?passport=${state.passport}&confirmed=1" style="${at("footer")}">Open the app</a>`));
    if (served.startsWith("/admin/tool/")) return response.writeHead(200, html).end(page("page of the school", ""));
    return response.writeHead(204).end();
  };

  const elsewhere = async (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? "/", "http://second.localhost");
    const state = stateOf(url);
    if (url.pathname === "/ticket") return response.writeHead(200, html).end(page("ticket", ""));
    if (state === undefined) return response.writeHead(404, html).end(page("no run", ""));
    const { id, visit } = state;
    if (url.pathname === "/start") {
      const cookie = visit.signIn === "cookie" ? { "set-cookie": `MoodleSession=${id}; Path=/; Secure; HttpOnly; SameSite=Lax` } : {};
      return response.writeHead(200, { ...html, ...cookie }).end(titled(`${button(visit.click(state))}${linkTo(visit.link(state))}`, "start", visit.head(state)));
    }
    if (url.pathname === "/hop") {
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      return response.writeHead(302, { location: launchAddress(state) }).end();
    }
    if (url.pathname === "/outer") return response.writeHead(200, html).end(page("outer", `<iframe src="${origins.third}/frame?run=${id}" style="border:0;width:400px;height:400px"></iframe>`));
    if (url.pathname === "/frame") return response.writeHead(200, html).end(titled(button(`location.href="${launchAddress(state)}"`), "frame"));
    if (url.pathname === "/university" && request.method === "POST") {
      await posted(state, url.pathname, request);
      state.signedIn = true;
      return response.writeHead(302, { location: launchAddress(state) }).end();
    }
    if (url.pathname === "/university") return response.writeHead(200, html).end(form("university"));
    return response.writeHead(404, html).end(page("no page", ""));
  };

  const answering = (handler: (request: IncomingMessage, response: ServerResponse) => Promise<unknown>) => (request: IncomingMessage, response: ServerResponse) => {
    handler(request, response).catch(() => response.destroy());
  };

  const servers = [createSecureServer(tls, answering(school)), createServer(answering(school)), createSecureServer(tls, answering(elsewhere)), createSecureServer(tls, answering(elsewhere))] as const;
  const [secure, plain, second, third] = await Promise.all([listening(servers[0]), listening(servers[1]), listening(servers[2]), listening(servers[3])]);
  const origins: Origins = {
    school: `https://school.localhost:${secure}`,
    schoolHttp: `http://school.localhost:${plain}`,
    second: `https://idp.school.localhost:${second}`,
    near: `https://school.localhost:${second}`,
    third: `https://other.localhost:${third}`,
  };

  return {
    origins,
    certificateHash: hash,
    visit: (visit) => {
      const id = randomBytes(8).toString("hex");
      const [passport, foreignPassport] = [`${id}a`, `${id}b`];
      const addressFor = (own: string) => `${visit.scheme}://token=${tokenFor(origins.school, own, id)}`;
      const state: State = {
        id,
        passport,
        foreignPassport,
        address: addressFor(passport),
        foreignAddress: addressFor(foreignPassport),
        ticket: `ticket-${randomBytes(12).toString("hex")}`,
        visit,
        seen: [],
        signedIn: false,
        secondFactorDone: false,
      };
      states.set(id, state);
      return state;
    },
    stop: async () => {
      await Promise.all(
        servers.map(
          (server) =>
            new Promise<void>((resolve) => {
              server.close(() => resolve());
              server.closeAllConnections();
            }),
        ),
      );
    },
  };
};
