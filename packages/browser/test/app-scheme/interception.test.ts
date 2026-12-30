import { describe, expect, test } from "bun:test";
import { type Answer, type Attempt, decide, patternsOf, wayOne } from "./interception.ts";

const attempt: Attempt = {
  site: "https://school.test:7443/moodle",
  siteHttp: "http://school.test:7080/moodle",
  launchPath: "/admin/tool/mobile/launch.php",
  secondFactorPath: "/admin/tool/mfa/auth.php",
  passport: "own",
};

const launch = `${attempt.site}${attempt.launchPath}?passport=own`;

const answered = (asked: string, more: Partial<Answer> = {}) => decide(attempt, false, true, { asked, document: true, workerScript: false, status: 200, location: undefined, redirected: false, ...more });

const redirected = (location: string, asked = launch) => answered(asked, { status: 302, location });

const shown = (path: string, signedIn = false) => decide(attempt, signedIn, true, { asked: `${attempt.site}${path}`, document: true, workerScript: false, status: 200, location: undefined, redirected: false }).act === "goesOn";

describe("a redirect of the school", () => {
  test("to any app scheme is taken with the address as it stands in the header", () => {
    const address = "Any.App+1://token=ab+c/d==";
    expect(redirected(address)).toEqual({ act: "takes", why: "appScheme", address });
  });

  test("is taken at each spelling of the host", () => {
    const hosts = ["https://school.test.:7443", "https://x@school.test:7443", "https://SCHOOL.test:7443", "http://school.test:7080", "http://school.test.:7080"];
    expect(hosts.map((host) => redirected("app://token=a", `${host}/anything`).act)).toEqual(hosts.map(() => "takes"));
  });

  test("to a web address goes on, and only the launch address with the passport of this attempt says that the person is signed in", () => {
    const relative = "/moodle/admin/tool/mobile/launch.php?passport=own";
    const elsewhere = `https://idp.test${attempt.launchPath}?passport=own`;
    expect([launch, relative, launch.replace("own", "other"), elsewhere, "../login/index.php"].map((location) => redirected(location).why)).toEqual(["signedIn", "signedIn", "redirect", "redirect", "redirect"]);
  });

  test("to a script, a file or an address that nobody can read is refused", () => {
    const locations = ["javascript:alert(1)", "data:text/html,x", "file:///etc/hosts", "blob:https://school.test/x", "about:blank", "https://["];
    expect(locations.map((location) => redirected(location).act)).toEqual(locations.map(() => "fails"));
  });
});

test("an answer of another host or another port goes on, whatever it holds", () => {
  const asked = ["https://idp.test/@school.test:7443/", "https://school.test:9443/", "https://notschool.test:7443/"];
  expect(asked.map((address) => redirected("app://token=a", address))).toEqual(asked.map(() => ({ act: "goesOn", why: "otherHost" })));
});

describe("a page of the school", () => {
  test("is shown before the sign-in under /login/ and /auth/ alone, in plain spelling", () => {
    const paths = ["/login/index.php", "/auth/oauth2/login.php", "/login/..%2Fadmin/tool/mobile/launch.php", "/login//index.php", "/loginx/index.php", "/admin/tool/mobile/launch.php", "/"];
    expect(paths.map((path) => shown(path))).toEqual([true, true, false, false, false, false, false]);
  });

  test("is refused after the sign-in, except the form of the second factor at its exact path", () => {
    const paths = ["/admin/tool/mfa/auth.php", "/login/index.php", "/admin/tool/mfa/auth.php/x", "/admin/tool/mfa/action.php"];
    expect(paths.map((path) => shown(path, true))).toEqual([true, false, false, false]);
  });

  test("ends the attempt after a redirect and leaves the page before it after a click", () => {
    expect([true, false].map((after) => answered(launch, { redirected: after }).act)).toEqual(["fails", "stays"]);
  });
});

test("the script of a service worker is refused at the school alone", () => {
  const asked = ["https://school.test:7443/sw.js", "http://school.test.:7080/moodle/login/sw.js", "https://idp.test/sw.js"];
  expect(asked.map((address) => answered(address, { document: false, workerScript: true }).act)).toEqual(["fails", "fails", "goesOn"]);
});

test("the patterns cover both protocols, a name in front of the host and a dot behind it", () => {
  expect(patternsOf({ ...attempt, site: "https://school.test:7443", siteHttp: "http://school.test" }, wayOne)).toEqual(
    ["https://school.test:7443/*", "https://*@school.test:7443/*", "https://school.test.:7443/*", "https://*@school.test.:7443/*", "http://school.test/*", "http://*@school.test/*", "http://school.test./*", "http://*@school.test./*"].map((urlPattern) => ({
      urlPattern,
      requestStage: "Response",
    })),
  );
});
