import { randomBytes } from "node:crypto";
import { Effect, type Scope } from "effect";
import { type Demand, isOperation, measurements, membership, operations, type Person, type PersonKey, people, Refused, siteInfoOf, slides, storedElsewhere, type Words } from "./term.ts";

export interface Plan {
  readonly folder?: `/${string}`;
  readonly address?: string;
  readonly name?: string;
  readonly signsInWith?: "app" | "browser" | "embedded browser";
  readonly provider?: string;
  readonly isMobileServiceOff?: true;
  readonly isInMaintenance?: true;
  readonly lacks?: ReadonlyArray<string>;
  readonly storage?: string;
  readonly exercises?: number;
  readonly lessons?: number;
  readonly isGradeHidden?: true;
  readonly forums?: number;
  readonly front?: { readonly leadsTo: string } | "answers every path with a page" | "never answers";
}

export interface Asked {
  readonly method: string;
  readonly path: string;
  readonly query: string;
  readonly body: string;
  readonly name?: string;
}

export interface Account extends Person {
  readonly password: string;
  readonly token: () => string;
  readonly fileKey: string;
}

export interface Moodle {
  readonly site: string;
  readonly origin: string;
  readonly accounts: Readonly<Record<PersonKey, Account>>;
  readonly asked: ReadonlyArray<Asked>;
  readonly count: (name: string) => number;
  readonly endToken: (person: PersonKey, how?: "expires") => void;
  readonly leaves: (person: PersonKey, course: number) => void;
  readonly demands: (person: PersonKey, demand: Demand) => void;
}

const signInTypes = { app: 1, browser: 2, "embedded browser": 3 } as const;

const messages = {
  "Limit must be between 1 and 50 (inclusive)": "error/Limit must be between 1 and 50 (inclusive)",
  accessexception: "Access control exception",
  errorcoursecontextnotvalid: "You cannot execute functions in the course context (course id:12). The context error message was: Course or activity not accessible.",
  filenotfound: "Sorry, the requested file could not be found",
  forcepasswordchangenotice: "You must change your password to proceed.",
  invalidlogin: "Invalid login, please try again",
  invalidparameter: "Invalid parameter value detected",
  invalidrecord: "Can't find data record in database table external_functions.",
  invalidtoken: "Invalid token - token not found",
  missingparam: "A required parameter was missing",
  nopermissions: "Sorry, but you do not currently have permissions to do that (View all grades).",
  nopermissiontoviewgrades: "Cannot view grades.",
  redirecterrordetected: "Unsupported redirect detected, script execution terminated",
  requirecorrectaccess: "Invalid url or port.",
  requireloginerror: "Course or activity not accessible. (Not enrolled)",
  servicenotavailable: "Web service is not available. (It doesn't exist or might be disabled.)",
  servicerequireslogin: "Web service is not available. (The session has been logged out or has expired.)",
  sitepolicynotagreed: "Site policy not agreed: https://learn.norvale.example/user/policy.php",
  sitemaintenance: "The site is undergoing maintenance and is currently not available",
  usernotfullysetup: "User not fully set-up",
} as const;

type ErrorCode = keyof typeof messages;

const classes: Partial<Record<ErrorCode, string>> = {
  accessexception: "webservice_access_exception",
  invalidparameter: "core\\exception\\invalid_parameter_exception",
  invalidrecord: "dml_missing_record_exception",
  nopermissions: "core\\exception\\required_capability_exception",
  requireloginerror: "core\\exception\\require_login_exception",
};

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

const scriptError = (errorcode: ErrorCode, status = 200) => json({ error: messages[errorcode], errorcode, stacktrace: null, debuginfo: null, reproductionlink: null }, status);

const exceptionOf = (errorcode: ErrorCode) => ({ exception: classes[errorcode] ?? "core\\exception\\moodle_exception", errorcode, message: messages[errorcode] });

const serviceError = (errorcode: ErrorCode, isJson: boolean) => {
  if (isJson) return json(exceptionOf(errorcode));
  const { exception, message } = exceptionOf(errorcode);
  return new Response(`<?xml version="1.0" encoding="UTF-8" ?>\n<EXCEPTION class="${exception}">\n<ERRORCODE>${errorcode}</ERRORCODE>\n<MESSAGE>${Bun.escapeHTML(message)}</MESSAGE>\n</EXCEPTION>\n`, { headers: { "content-type": "application/xml; charset=utf-8" } });
};

const pageOf = (title: string, status = 200) => new Response(`<!doctype html><title>${Bun.escapeHTML(title)}</title><p>${Bun.escapeHTML(title)}</p>`, { status, headers: { "content-type": "text/html; charset=utf-8" } });

const leadTo = (location: string, status = 303) => new Response(null, { status, headers: { location } });

const wordsOf = (sent: URLSearchParams): Words => {
  const whole = (value: string) => (/^-?\d+$/u.test(value) ? Number(value) : NaN);
  return {
    number: (name) => {
      const value = sent.get(name);
      return value === null ? undefined : whole(value);
    },
    numbers: (name) => [...sent].filter(([key]) => key.startsWith(`${name}[`)).map(([, value]) => whole(value)),
    isFiltered: sent.get("moodlewssettingfilter") === "true",
  };
};

const publicConfigOf = (site: string, plan: Plan, name: string) => ({
  wwwroot: site,
  httpswwwroot: site,
  sitename: name,
  guestlogin: 0,
  rememberusername: 0,
  authloginviaemail: 0,
  registerauth: "",
  forgottenpasswordurl: "",
  authinstructions: "",
  authnoneenabled: 0,
  enablewebservices: 1,
  enablemobilewebservice: plan.isMobileServiceOff ? 0 : 1,
  maintenanceenabled: plan.isInMaintenance ? 1 : 0,
  maintenancemessage: plan.isInMaintenance ? "<p>Back on Monday.</p>" : "",
  mobilecssurl: "",
  tool_mobile_disabledfeatures: "",
  country: "",
  agedigitalconsentverification: false,
  autolang: 1,
  lang: "en",
  langmenu: 1,
  langlist: "",
  locale: "",
  tool_mobile_minimumversion: "",
  tool_mobile_iosappid: "633359593",
  tool_mobile_androidappid: "com.moodle.moodlemobile",
  tool_mobile_setuplink: "",
  tool_mobile_qrcodetype: 0,
  supportpage: "",
  supportavailability: 1,
  showloginform: plan.provider === undefined ? 1 : 0,
  typeoflogin: signInTypes[plan.signsInWith ?? "app"],
  launchurl: `${site}/admin/tool/mobile/launch.php`,
  identityproviders: plan.provider === undefined ? [] : [{ name: plan.provider, iconurl: "", url: `${site}/auth/oauth2/login.php?id=1&wantsurl=%2F&sesskey=invented` }],
  warnings: [],
});

const secret = () => randomBytes(16).toString("hex");

const decodeCalls = (body: string): ReadonlyArray<{ readonly index: number; readonly methodname: string }> | undefined => {
  try {
    const calls: unknown = JSON.parse(body);
    return Array.isArray(calls) ? calls : undefined;
  } catch {
    return undefined;
  }
};

export const startMoodle = (plan: Plan = {}): Effect.Effect<Moodle, never, Scope.Scope> =>
  Effect.gen(function* () {
    const { folder = "", name = "Norvale School", lacks = [], storage = "https://storage.norvale.example", exercises = 0, lessons = 0, isGradeHidden = false, forums = 0, front } = plan;
    const tokens: Record<PersonKey, string> = { ines: secret(), tomas: secret() };
    const expired = new Set<string>();
    const accountOf = (person: PersonKey): Account => ({ ...people[person], password: `Invented-${secret()}`, token: () => tokens[person], fileKey: secret() });
    const accounts = { ines: accountOf("ines"), tomas: accountOf("tomas") };
    const asked: Array<Asked> = [];
    const functions = ["core_webservice_get_site_info", ...Object.keys(operations)].filter((of) => !lacks.includes(of));
    const left = new Set<string>();
    const demanded = new Map<number, Demand>();
    const term = { exercises, lessons, isGradeHidden, forums, left, demanded };
    let site = "";

    const holderOf = (token: string | null): Account | ErrorCode => {
      if (expired.delete(token ?? "")) return "accessexception";
      const account = Object.values(accounts).find((one) => one.token() === token);
      if (account === undefined) return "invalidtoken";
      if (plan.isInMaintenance) return "sitemaintenance";
      return plan.isMobileServiceOff ? "accessexception" : account;
    };

    const answerCalls = (body: string) => {
      const calls = decodeCalls(body);
      if (calls === undefined) return json({ error: "Coding error detected, it must be fixed by a programmer: Invalid json in request: Syntax error", errorcode: "codingerror", stacktrace: null, debuginfo: null, reproductionlink: null });
      return json(
        calls.map(({ methodname }) => {
          if (methodname === "tool_mobile_get_public_config") return { error: false, data: publicConfigOf(site, plan, name) };
          const errorcode = functions.includes(methodname) ? "servicerequireslogin" : "invalidrecord";
          return { error: true, exception: { message: messages[errorcode], errorcode, link: `${site}/`, moreinfourl: "" } };
        }),
      );
    };

    const giveToken = (sent: URLSearchParams) => {
      if (sent.get("appsitecheck") === "1") return json({ appsitecheck: "ok" });
      const [username, password, service] = [sent.get("username"), sent.get("password"), sent.get("service")];
      if (username === null || password === null || service === null) return scriptError("missingparam");
      const account = Object.values(accounts).find((one) => one.username === username.trim().toLowerCase() && one.password === password);
      if (account === undefined) return scriptError("invalidlogin");
      if (plan.isInMaintenance) return scriptError("sitemaintenance");
      if (plan.isMobileServiceOff || service !== "moodle_mobile_app") return scriptError("servicenotavailable");
      return json({ token: account.token(), privatetoken: null });
    };

    const operate = (sent: URLSearchParams) => {
      const isJson = sent.get("moodlewsrestformat") === "json";
      const holder = holderOf(sent.get("wstoken"));
      if (typeof holder === "string") return serviceError(holder, isJson);
      const of = sent.get("wsfunction") ?? "";
      if (of === "") return serviceError("invalidparameter", isJson);
      if (!functions.includes(of)) return serviceError("invalidrecord", isJson);
      const words = wordsOf(sent);
      const answer = isOperation(of) ? operations[of](site, holder, words, term) : siteInfoOf(site, name, holder, holder.fileKey, functions);
      if (answer instanceof Refused) return serviceError(answer.errorcode, isJson);
      return isJson ? json(answer) : new Response('<?xml version="1.0" encoding="UTF-8" ?>\n<RESPONSE>\n</RESPONSE>\n', { headers: { "content-type": "application/xml; charset=utf-8" } });
    };

    const giveFile = (path: string, sent: URLSearchParams) => {
      if (!sent.has("token")) return scriptError("missingparam");
      const holder = holderOf(sent.get("token"));
      if (typeof holder === "string") return scriptError(holder);
      if (path === storedElsewhere.path) return leadTo(`${storage}/microscope.mp4`, 302);
      const file = [slides, measurements].find((one) => one.path === path);
      if (file === undefined) return scriptError("filenotfound", 404);
      return new Response(file.body, { headers: { "content-type": file.type, "content-disposition": `attachment; filename="${path.slice(path.lastIndexOf("/") + 1)}"`, "access-control-allow-origin": "*" } });
    };

    const endToken = (person: PersonKey, how?: "expires") => {
      if (how === "expires") expired.add(tokens[person]);
      tokens[person] = secret();
    };

    const answer = (host: string, path: string, sent: URLSearchParams, body: string) => {
      if (front === "answers every path with a page") return pageOf("Another program");
      if (front !== undefined && front !== "never answers") return leadTo(front.leadsTo, 302);
      if (!path.startsWith(`${folder}/`)) return pageOf("Not found", 404);
      const script = path.slice(folder.length);
      if (host !== new URL(site).host) {
        if (script === "/login/token.php") return scriptError("requirecorrectaccess");
        return script.startsWith("/lib/ajax/") || script.startsWith("/webservice/pluginfile.php/") ? scriptError("redirecterrordetected") : leadTo(`${site}${script}`);
      }
      if (script === "/lib/ajax/service-nologin.php") return answerCalls(body);
      if (script === "/login/token.php") return giveToken(sent);
      if (script === "/webservice/rest/server.php") return operate(sent);
      if (script.startsWith("/webservice/pluginfile.php/")) return giveFile(script.slice("/webservice/pluginfile.php".length), sent);
      return script === "/" ? pageOf(name) : pageOf("Not found", 404);
    };

    const nameOf = (body: string, sent: URLSearchParams) => sent.get("wsfunction") ?? decodeCalls(body)?.[0]?.methodname;

    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          idleTimeout: 0,
          fetch: async (request) => {
            const url = new URL(request.url);
            const body = await request.text();
            const isForm = request.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded") ?? false;
            const sent = new URLSearchParams([...url.searchParams, ...(isForm ? new URLSearchParams(body) : [])]);
            const called = nameOf(body, sent);
            asked.push({ method: request.method, path: url.pathname, query: url.search, body, ...(called === undefined ? {} : { name: called }) });
            return front === "never answers" ? new Promise<Response>(() => {}) : answer(request.headers.get("host") ?? "", url.pathname, sent, body);
          },
        }),
      ),
      (running) => Effect.promise(() => running.stop(true)),
    );
    const origin = `http://127.0.0.1:${server.port}`;
    site = plan.address ?? `${origin}${folder}`;
    return { site, origin, accounts, asked, count: (of) => asked.filter((one) => one.name === of).length, endToken, leaves: (person, course) => left.add(membership(people[person].id, course)), demands: (person, demand) => demanded.set(people[person].id, demand) };
  });
