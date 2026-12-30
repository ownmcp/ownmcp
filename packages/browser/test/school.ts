import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import { probeScheme } from "./programs.ts";

export type Asked = { readonly method: string; readonly path: string; readonly served: string; readonly query: URLSearchParams; readonly body: string };

export type Reply = { readonly status?: number; readonly location?: string; readonly page?: string; readonly script?: string; readonly headers?: Readonly<Record<string, string>> } | "breaks" | "neverAnswers";

export type Plan = {
  readonly base?: string;
  readonly signedIn?: true;
  readonly factor?: "auth.php" | "action.php" | "auth.php/x";
  readonly protected?: true;
  readonly form?: string;
  readonly more?: string;
  readonly launch?: (school: School) => Reply;
  readonly pages?: Readonly<Record<string, (asked: Asked, school: School) => Reply | undefined>>;
};

export type School = {
  readonly id: string;
  readonly site: string;
  readonly launch: string;
  readonly key: string;
  readonly provider: string;
  readonly seen: Array<Asked>;
  signedIn: boolean;
  factorDone: boolean;
  passedServer: boolean;
};

const servedPath = (raw: string) => {
  const decoded = raw.replace(/%([0-9a-f]{2})/giu, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
  const kept: Array<string> = [];
  for (const segment of decoded.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") kept.pop();
    else kept.push(segment);
  }
  return `/${kept.join("/")}`;
};

export const titled = (title: string, body = ""): Reply => ({ page: `<!doctype html><title>${title}</title><body style="margin:0">${body}` });

export const wideLink = (address: string) => `<a id="link" href="${address}" style="position:absolute;left:0;top:0;width:600px;height:400px;background:#eee">link</a>`;

export const opensTheApp = (address: string) => titled("launch page", `<a id="open" href="${address}">open</a><script>document.getElementById("open").click()</script>`);

export const form = (action: string, fields: string, script: string) => `<form id="form" method="post" action="${action}">${fields}</form>${script}`;

export const sendsItself = `<script>document.getElementById("form").submit()</script>`;

const answered = (reply: Reply, response: ServerResponse) => {
  if (reply === "neverAnswers") return;
  if (reply === "breaks") return void response.destroy();
  const { status, location, page, script, headers = {} } = reply;
  const type = script === undefined ? "text/html; charset=utf-8" : "text/javascript";
  response.writeHead(status ?? (location === undefined ? 200 : 303), { "content-type": type, "cache-control": "no-store", ...(location === undefined ? {} : { location }), ...headers });
  response.end(page ?? script ?? "");
};

export const launchPath = "/admin/tool/mobile/launch.php";

export const factorPath = "/admin/tool/mfa/auth.php";

const listening = (handler: (request: IncomingMessage) => Promise<Reply>) =>
  new Promise<{ readonly port: number; readonly stop: () => Promise<void> }>((resolve) => {
    const server = createServer((request, response) => {
      handler(request).then(
        (reply) => answered(reply, response),
        () => response.destroy(),
      );
    });
    server.listen(0, "127.0.0.1", () =>
      resolve({
        port: (server.address() as AddressInfo).port,
        stop: () =>
          new Promise((stopped) => {
            server.close(() => stopped());
            server.closeAllConnections();
          }),
      }),
    );
  });

const askedIn = async (request: IncomingMessage): Promise<Asked> => {
  const target = request.url ?? "/";
  const raw = target.replace(/\?.*$/su, "");
  return { method: request.method ?? "GET", path: raw, served: servedPath(raw), query: new URLSearchParams(target.slice(raw.length + 1)), body: await text(request) };
};

const answerOf = (plan: Plan, school: School, asked: Asked): Reply => {
  const { base = "", form: script = sendsItself, more = "" } = plan;
  const { served, method, body } = asked;
  const own = plan.pages?.[served]?.(asked, school);
  if (own !== undefined) return own;
  if (served === "/Shibboleth.sso/SAML2/POST") {
    school.passedServer = true;
    return { location: school.launch };
  }
  if (plan.protected && !school.passedServer) return served === "/favicon.ico" ? { status: 404 } : { location: `${school.provider}/sso` };
  if (served === `${base}${launchPath}`) {
    if (!school.signedIn) return { location: "../../../login/index.php" };
    if (plan.factor !== undefined && !school.factorDone) return { location: `${school.site}/admin/tool/mfa/${plan.factor}` };
    if (asked.query.has("confirmed")) return opensTheApp(school.key);
    return plan.launch?.(school) ?? { location: school.key };
  }
  if (served === `${base}/login/index.php`) {
    if (method === "POST") {
      school.signedIn = true;
      return { location: school.launch };
    }
    return titled("sign in", `${form("", `<input id="name" name="username" value="invented"><input id="password" name="password" value="invented">`, script)}${more}`);
  }
  if (served === `${base}${factorPath}`) {
    if (method === "POST" && body.includes("logout")) {
      school.signedIn = false;
      return { location: school.launch };
    }
    if (method === "POST") {
      school.factorDone = true;
      return { location: school.launch };
    }
    return titled("second factor", form("", `<input id="code" name="verificationcode" value="123456">`, plan.form === undefined ? sendsItself : ""));
  }
  return served === "/favicon.ico" ? { status: 404 } : titled("page of the school");
};

export const providerForm = (school: School, script = sendsItself) => titled("identity provider", form(`${new URL(school.site).origin}/Shibboleth.sso/SAML2/POST`, `<input id="answer" name="SAMLResponse" value="invented">`, script));

export const withSchool = async <A>(plan: Plan, use: (school: School) => Promise<A>, elsewhere: (asked: Asked, school: School) => Reply | Promise<Reply> = (_, school) => providerForm(school)) => {
  const id = randomBytes(16).toString("hex");
  let school: School | undefined;
  const own = await listening(async (request) => {
    const asked = await askedIn(request);
    if (school === undefined) return { status: 404 };
    if (asked.served !== "/favicon.ico") school.seen.push(asked);
    return answerOf(plan, school, asked);
  });
  const other = await listening(async (request) => {
    const asked = await askedIn(request);
    return school === undefined || asked.served === "/favicon.ico" ? { status: 404 } : elsewhere(asked, school);
  });
  const site = `http://school.localhost:${own.port}${plan.base ?? ""}`;
  school = {
    id,
    site,
    launch: `${site}${launchPath}?service=moodle_mobile_app&passport=${id.slice(0, 8)}`,
    key: `${probeScheme}://token=${id}+/==`,
    provider: `http://provider.localhost:${other.port}`,
    seen: [],
    signedIn: plan.signedIn ?? false,
    factorDone: false,
    passedServer: false,
  };
  try {
    return await use(school);
  } finally {
    await Promise.all([own.stop(), other.stop()]);
  }
};
