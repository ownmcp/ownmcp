import { describe, expect, test } from "bun:test";
import { Redacted } from "effect";
import { patternsOf, pausedReader, type SignInPage } from "./paused.ts";
import { type Answer, signInRules } from "./sign-in-rules.ts";

const school: SignInPage = { site: "https://school.example/moodle", address: "https://school.example/moodle/admin/tool/mobile/launch.php?passport=own", scheme: "site" };

const mfa = `${school.site}/admin/tool/mfa/auth.php`;

const login = `${school.site}/login/index.php`;

type Seen = { readonly url: string; readonly status?: number; readonly location?: string; readonly type?: string; readonly method?: string; readonly follows?: boolean; readonly broke?: string; readonly headers?: Readonly<Record<string, string>> };

const paramsOf = ({ url, status, location, type = "Document", method = "GET", follows = false, broke, headers = {} }: Seen) => ({
  requestId: "held",
  request: { url, method, headers },
  resourceType: type,
  ...(follows ? { redirectedRequestId: "before" } : {}),
  ...(broke === undefined ? { responseStatusCode: status ?? (location === undefined ? 200 : 302) } : { responseErrorReason: broke }),
  responseHeaders: location === undefined ? [] : [{ name: "Location", value: location }],
});

const toldOf = (answer: Answer | undefined) => {
  if (answer === undefined) return "nothing";
  if (answer.act === "take") return `take ${Redacted.value(answer.address)}`;
  return answer.act === "refuse" && answer.end !== undefined ? `end ${answer.end.reason}${answer.end.status ?? ""}` : answer.act;
};

const answersOn = (page: SignInPage, ...seen: ReadonlyArray<Seen>) => {
  const read = pausedReader(page);
  const decide = signInRules();
  return seen.map((one) => {
    const paused = read(paramsOf(one));
    return toldOf(paused === undefined ? undefined : decide(paused));
  });
};

const answers = (...seen: ReadonlyArray<Seen>) => answersOn(school, ...seen);

const opening: Seen = { url: school.address, location: login };

const signedIn: Seen = { url: login, method: "POST", location: school.address };

const after = (...before: ReadonlyArray<Seen>) => (...seen: ReadonlyArray<Seen>) => seen.map((one) => answers(...before, one).at(-1));

describe("a page of the school", () => {
  test("is shown before the sign-in in the two folders alone, under the path of the site and in plain spelling", () => {
    const paths = ["/moodle/login/index.php", "/moodle/login/", "/moodle/auth/oauth2/login.php", "/login/index.php", "/moodle/loginx/index.php", "/moodle/my/", "/moodle/login//index.php", "/moodle/login/..%2Fadmin/tool/mobile/launch.php", "/moodle/login/%69ndex.php", "/moodle/login/index.php;x", "/moodlex/login/index.php"];
    expect(after(opening)(...paths.map((path) => ({ url: `https://school.example${path}` })))).toEqual(["goOn", "goOn", "goOn", ...paths.slice(3).map(() => "stay")]);
  });

  test("is refused after the sign-in, except the form of the second factor at its exact address", () => {
    const paths = ["/admin/tool/mfa/auth.php", "/admin/tool/mfa/auth.php/x", "/admin/tool/mfa/%61uth.php", "/admin/tool/mfa/action.php", "/login/index.php", "/login/change_password.php"];
    expect(after(opening, signedIn)(...paths.map((path) => ({ url: `${school.site}${path}`, follows: true })))).toEqual(["goOn", "end leadsElsewhere", "end leadsElsewhere", "end factorSetup", "end leadsElsewhere", "end leadsElsewhere"]);
  });

  test("is refused after the sign-in, also when another page than the launch address leads to the sign-in page, or the launch address to one beside the site", () => {
    const shown = { url: login, follows: true };
    expect(answers(opening, signedIn, { url: `${school.site}/x.php`, location: login }, shown)).toEqual(["goOn", "goOn", "goOn", "end leadsElsewhere"]);
    expect(answers(opening, signedIn, { url: school.address, location: "/login/index.php", follows: true }, shown)).toEqual(["goOn", "goOn", "goOn", "end leadsElsewhere"]);
  });

  test("leaves the page before it after a click, and its pictures and scripts load", () => {
    expect(after(opening)({ url: `${school.site}/summary.php` }, { url: `${school.site}/theme.css`, type: "Stylesheet" }, { url: `${school.site}/theme.css`, type: "Stylesheet", broke: "Failed" })).toEqual(["stay", "goOn", "goOn"]);
  });

  test("ends the attempt with the status of a refused answer to a form, and like a page that the school leads to without an error", () => {
    const form = { url: `${school.site}/Shibboleth.sso/SAML2/POST`, method: "POST" };
    expect(after(opening)({ ...form, status: 500 }, { ...form, status: 400 }, form)).toEqual(["end failed500", "end failed400", "end leadsElsewhere"]);
  });

  test("ends the attempt at the first address with its status, unless it is one that is shown", () => {
    expect([503, 200, 401].map((status) => answers({ url: school.address, status })[0])).toEqual(["end notOpen503", "end notOpen200", "end notOpen401"]);
    expect(answersOn({ ...school, address: login }, { url: login })).toEqual(["end notOpen200"]);
    expect(answersOn({ ...school, address: `${school.site}/auth/start.php` }, { url: `${school.site}/auth/other.php` })).toEqual(["goOn"]);
  });

  test("ends the attempt when its connection breaks, before any other rule", () => {
    expect(after(opening)({ url: login, broke: "Failed" }, { url: mfa, broke: "ConnectionReset" }, { ...signedIn, broke: "Failed" })).toEqual(["end noAnswer", "end noAnswer", "end noAnswer"]);
    expect(answers({ url: school.address, broke: "ConnectionRefused" })).toEqual(["end noAnswer"]);
  });
});

describe("the launch address after the sign-in", () => {
  test("says without a redirect that the school gives no key, and from 500 on that it has an error", () => {
    expect(after(opening, signedIn)(...[404, 200, 403, 500, 503].map((status) => ({ url: school.address, status, follows: true })))).toEqual(["end noKey", "end noKey", "end noKey", "end failed500", "end failed503"]);
  });

  test("leads to the sign-in page as a cancelled second factor only once its form was shown", () => {
    const back = { url: school.address, location: login, follows: true };
    expect(answers(opening, signedIn, back, { url: login, follows: true })).toEqual(["goOn", "goOn", "goOn", "goOn"]);
    expect(answers(opening, signedIn, { url: school.address, location: mfa, follows: true }, { url: mfa, follows: true }, { url: mfa, method: "POST", location: school.address }, back)).toEqual(["goOn", "goOn", "goOn", "goOn", "goOn", "end cancelled"]);
  });

  test("counts with the passport of this attempt alone", () => {
    const foreign = school.address.replace("own", "other");
    expect(answers(opening, { ...signedIn, location: foreign }, { url: login })).toEqual(["goOn", "goOn", "goOn"]);
    expect(answers(opening, { ...signedIn, location: "/moodle/admin/tool/mobile/launch.php?urlscheme=x&passport=own" }, { url: login })).toEqual(["goOn", "goOn", "stay"]);
  });
});

describe("a redirect of the school", () => {
  const leads = (location: string, page = school) => answersOn(page, { url: school.address, location })[0];

  test("to an app is taken as it stands in the header, at each spelling of the host", () => {
    const address = "Any.App+1://token=ab+c/d==";
    expect(leads(address)).toBe(`take ${address}`);
    const hosts = ["https://school.example.", "https://x@school.example", "https://SCHOOL.example", "http://school.example", "http://school.example."];
    expect(hosts.map((host) => answers({ url: `${host}/anything`, location: address })[0])).toEqual(hosts.map(() => `take ${address}`));
  });

  test("to an app is taken with each status of a redirect, and from a request of a script too", () => {
    const seen: ReadonlyArray<Seen> = [...[301, 302, 303, 307, 308].map((status) => ({ url: school.address, status })), { url: school.address, type: "Fetch" }];
    expect(seen.map((one) => answers({ ...one, location: "app://token=x" })[0])).toEqual(seen.map(() => "take app://token=x"));
  });

  test("to another app than the named one, to a script, a file or an address that nobody can read ends the attempt", () => {
    expect([leads("other://x", { ...school, scheme: "moodlemobile" }), leads("moodlemobile://x", { ...school, scheme: "moodlemobile" })]).toEqual(["end badAddress", "take moodlemobile://x"]);
    const locations = ["javascript:alert(1)", "data:text/html,x", "file:///etc/hosts", "blob:https://school.example/x", "about:blank", "ftp://school.example/", "site://token=x", "https://["];
    expect(locations.map((location) => leads(location))).toEqual(locations.map(() => "end badAddress"));
  });

  test("to a web address goes on", () => {
    expect(["https://idp.example/sso?ticket=1", "../login/index.php", "//idp.example/"].map((location) => leads(location))).toEqual(["goOn", "goOn", "goOn"]);
  });
});

test("an answer of another host or another port goes on, whatever it holds", () => {
  const urls = ["https://idp.example/@school.example/", "https://school.example:9443/", "https://notschool.example/", "https://school.example.evil.example/"];
  expect(urls.map((url) => answers({ url, location: "app://token=a" })[0])).toEqual(urls.map(() => "goOn"));
});

test("the script of a service worker is refused at the school alone", () => {
  const headers = { "service-worker": "script" };
  const seen = ["https://school.example/sw.js", "http://school.example./moodle/login/sw.js", "https://idp.example/sw.js"].map((url) => ({ url, type: "Other", headers }));
  expect(seen.map((one) => answers(one)[0])).toEqual(["refuse", "refuse", "goOn"]);
});

test("a page that nobody can judge ends the attempt, and any other request is refused alone", () => {
  expect(answers({ url: "https://[" })).toEqual(["end badAddress"]);
  expect(answers({ url: "https://[", type: "Image" }, opening)).toEqual(["refuse", "goOn"]);
  const read = pausedReader(school);
  const judged = (params: object) => {
    const paused = read(params);
    return paused === undefined ? "nothing" : toldOf(signInRules()(paused));
  };
  const withoutStatus = Object.fromEntries(Object.entries(paramsOf({ url: login })).filter(([name]) => name !== "responseStatusCode"));
  expect([withoutStatus, { ...withoutStatus, resourceType: "Image" }].map(judged)).toEqual(["end badAddress", "refuse"]);
  expect([{ requestId: "held", resourceType: "Document" }, { requestId: "held", resourceType: 7 }, { requestId: "held" }, { requestId: "held", resourceType: "Image" }, {}].map(judged)).toEqual(["end badAddress", "end badAddress", "end badAddress", "refuse", "nothing"]);
});

test("the patterns cover both protocols, a name in front of the host and a dot behind it, with the port of the site", () => {
  const named = (site: string) => patternsOf({ ...school, site }).map(({ urlPattern, requestStage }) => `${requestStage} ${urlPattern}`);
  expect(named("https://school.example:8443/moodle")).toEqual(
    ["https://school.example:8443/*", "https://*@school.example:8443/*", "https://school.example.:8443/*", "https://*@school.example.:8443/*", "http://school.example:8443/*", "http://*@school.example:8443/*", "http://school.example.:8443/*", "http://*@school.example.:8443/*"].map((pattern) => `Response ${pattern}`),
  );
  expect(named("https://school.example")).toContain("Response http://*@school.example./*");
});
