import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { type Moodle, type Plan, startMoodle } from "./server.ts";
import { measurements, slides } from "./term.ts";

const withMoodle = <A>(plan: Plan, use: (moodle: Moodle) => Promise<A>) => Effect.runPromise(Effect.scoped(Effect.flatMap(startMoodle(plan), (moodle) => Effect.promise(() => use(moodle)))));

const post = (address: string, words: Readonly<Record<string, string>> = {}, headers: Readonly<Record<string, string>> = {}) => fetch(address, { method: "POST", redirect: "manual", body: new URLSearchParams(words), headers });

const askConfig = (site: string, headers: Readonly<Record<string, string>> = {}) =>
  fetch(`${site}/lib/ajax/service-nologin.php`, { method: "POST", redirect: "manual", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify([{ index: 0, methodname: "tool_mobile_get_public_config", args: {} }]) });

const call = async ({ site }: Moodle, wstoken: string, wsfunction: string, words: Readonly<Record<string, string>> = {}) => {
  const response = await post(`${site}/webservice/rest/server.php`, { wstoken, wsfunction, moodlewsrestformat: "json", ...words });
  expect(response.status).toBe(200);
  return response.json();
};

const signIn = async ({ site }: Moodle, username: string, password: string, service = "moodle_mobile_app") => (await post(`${site}/login/token.php`, { username, password, service })).json();

const fileAt = ({ site }: Moodle, path: string) => `${site}/webservice/pluginfile.php${path}`;

describe("the public config of a Moodle site", () => {
  for (const [signsInWith, typeoflogin] of [
    ["app", 1],
    ["browser", 2],
    ["embedded browser", 3],
  ] as const) {
    test(`names the site, its launch page and a sign-in with the ${signsInWith}`, async () => {
      await withMoodle({ folder: "/moodle", signsInWith }, async ({ site, origin }) => {
        expect(site).toBe(`${origin}/moodle`);
        expect(await (await askConfig(site)).json()).toMatchObject([{ error: false, data: { wwwroot: site, sitename: "Norvale School", typeoflogin, launchurl: `${site}/admin/tool/mobile/launch.php`, enablemobilewebservice: 1, maintenanceenabled: 0, showloginform: 1, identityproviders: [] } }]);
      });
    });
  }

  test("names an identity provider, a service that is off and a maintenance", async () => {
    await withMoodle({ provider: "Norvale ID", isMobileServiceOff: true, isInMaintenance: true }, async ({ site }) => {
      expect(await (await askConfig(site)).json()).toMatchObject([{ data: { enablemobilewebservice: 0, maintenanceenabled: 1, showloginform: 0, identityproviders: [{ name: "Norvale ID", url: expect.stringContaining(`${site}/auth/oauth2/login.php?id=1`) }] } }]);
    });
  });

  test("is the only call that needs no token", async () => {
    await withMoodle({}, async ({ site }) => {
      const answer = await fetch(`${site}/lib/ajax/service-nologin.php`, { method: "POST", body: JSON.stringify([{ index: 0, methodname: "core_webservice_get_site_info", args: {} }]) });
      expect(await answer.json()).toMatchObject([{ error: true, exception: { errorcode: "servicerequireslogin" } }]);
    });
  });
});

describe("an address that is no site", () => {
  test("gets a page that is missing outside of the folder", async () => {
    await withMoodle({ folder: "/moodle" }, async ({ origin }) => {
      const answer = await askConfig(origin);
      expect([answer.status, answer.headers.get("content-type")]).toEqual([404, "text/html; charset=utf-8"]);
    });
  });

  test("gets a page with status 200 where another program answers every path", async () => {
    await withMoodle({ front: "answers every path with a page" }, async ({ site }) => {
      const answer = await askConfig(site);
      expect([answer.status, answer.headers.get("content-type")]).toEqual([200, "text/html; charset=utf-8"]);
    });
  });

  test("leads away where a sign-in protects the whole server", async () => {
    await withMoodle({ front: { leadsTo: "https://login.norvale.example/sso" } }, async ({ site }) => {
      const answer = await askConfig(site);
      expect([answer.status, answer.headers.get("location")]).toEqual([302, "https://login.norvale.example/sso"]);
    });
  });

  test("stays silent, and the question is counted", async () => {
    await withMoodle({ front: "never answers" }, async ({ site, count }) => {
      const answered = askConfig(site).then(
        () => "answered",
        () => "closed",
      );
      while (count("tool_mobile_get_public_config") === 0) await Bun.sleep(1);
      expect(await Promise.race([answered, Bun.sleep(50).then(() => "silent")])).toBe("silent");
    });
  });

  test("gets an error without the right address on a wrong host, and a page leads to the right one", async () => {
    await withMoodle({ address: "https://learn.norvale.example" }, async ({ origin }) => {
      expect(await (await askConfig(origin)).json()).toEqual({ error: "Unsupported redirect detected, script execution terminated", errorcode: "redirecterrordetected", stacktrace: null, debuginfo: null, reproductionlink: null });
      expect(await (await post(`${origin}/login/token.php`)).json()).toMatchObject({ errorcode: "requirecorrectaccess" });
      expect((await fetch(`${origin}/login/index.php`, { redirect: "manual" })).headers.get("location")).toBe("https://learn.norvale.example/login/index.php");
      expect(await (await askConfig(origin, { host: "learn.norvale.example" })).json()).toMatchObject([{ data: { wwwroot: "https://learn.norvale.example" } }]);
    });
  });
});

describe("a sign-in with user name and password", () => {
  test("gives each person a token of their own", async () => {
    await withMoodle({}, async (moodle) => {
      const { ines, tomas } = moodle.accounts;
      expect(await signIn(moodle, "Ines.Varga", ines.password)).toEqual({ token: ines.token(), privatetoken: null });
      expect(await signIn(moodle, tomas.username, tomas.password)).toEqual({ token: tomas.token(), privatetoken: null });
      expect(await signIn(moodle, ines.username, tomas.password)).toMatchObject({ errorcode: "invalidlogin" });
      expect(ines.token()).not.toBe(tomas.token());
    });
  });

  test("is refused during a maintenance and without the mobile service", async () => {
    await withMoodle({ isInMaintenance: true }, async (moodle) => {
      expect(await signIn(moodle, "ines.varga", moodle.accounts.ines.password)).toMatchObject({ errorcode: "sitemaintenance" });
      expect(await call(moodle, moodle.accounts.ines.token(), "core_webservice_get_site_info")).toMatchObject({ errorcode: "sitemaintenance" });
    });
    await withMoodle({ isMobileServiceOff: true }, async (moodle) => {
      expect(await signIn(moodle, "ines.varga", moodle.accounts.ines.password)).toMatchObject({ errorcode: "servicenotavailable" });
      expect(await call(moodle, moodle.accounts.ines.token(), "core_webservice_get_site_info")).toMatchObject({ errorcode: "accessexception" });
    });
  });
});

describe("a call with a token", () => {
  test("names the person of the token and the functions of the site", async () => {
    await withMoodle({ lacks: ["gradereport_user_get_grade_items"] }, async (moodle) => {
      const { ines, tomas } = moodle.accounts;
      const info = await call(moodle, tomas.token(), "core_webservice_get_site_info");
      expect(info).toMatchObject({ userid: 7, username: "tomas.brandl", fullname: "Tomas Brandl", siteurl: moodle.site, sitename: "Norvale School" });
      expect(info.functions.map(({ name }: { readonly name: string }) => name)).not.toContain("gradereport_user_get_grade_items");
      expect(await call(moodle, ines.token(), "core_webservice_get_site_info")).toMatchObject({ userid: 4 });
      expect(await call(moodle, ines.token(), "gradereport_user_get_grade_items", { courseid: "12", userid: "4" })).toMatchObject({ errorcode: "invalidrecord" });
    });
  });

  test("ends with one refused access and then an unknown token once the token expired, and a new sign-in gives another", async () => {
    await withMoodle({}, async (moodle) => {
      const { ines, tomas } = moodle.accounts;
      const old = ines.token();
      moodle.endToken("ines", "expires");
      expect(await call(moodle, old, "core_webservice_get_site_info")).toEqual({ exception: "webservice_access_exception", errorcode: "accessexception", message: "Access control exception" });
      expect(await call(moodle, old, "core_webservice_get_site_info")).toMatchObject({ errorcode: "invalidtoken" });
      const { token } = await signIn(moodle, ines.username, ines.password);
      expect(token).not.toBe(old);
      expect(await call(moodle, token, "core_webservice_get_site_info")).toMatchObject({ userid: 4 });
      const taken = tomas.token();
      moodle.endToken("tomas");
      expect(await call(moodle, taken, "core_webservice_get_site_info")).toEqual({ exception: "core\\exception\\moodle_exception", errorcode: "invalidtoken", message: "Invalid token - token not found" });
    });
  });

  test("gets XML unless it asks for JSON", async () => {
    await withMoodle({}, async ({ site }) => {
      const answer = await post(`${site}/webservice/rest/server.php`, { wstoken: "none", wsfunction: "core_webservice_get_site_info" });
      expect(await answer.text()).toContain("<ERRORCODE>invalidtoken</ERRORCODE>");
    });
  });

  test("is written down with its name, its words and what the address held", async () => {
    await withMoodle({}, async (moodle) => {
      const token = moodle.accounts.ines.token();
      await call(moodle, token, "core_enrol_get_users_courses", { userid: "4" });
      await fetch(`${moodle.site}/webservice/rest/server.php?wstoken=${token}&wsfunction=core_enrol_get_users_courses&userid=4`);
      expect(moodle.count("core_enrol_get_users_courses")).toBe(2);
      expect(moodle.asked.map(({ method, query, body }) => [method, query.includes(token), body.includes(token)])).toEqual([
        ["POST", false, true],
        ["GET", true, false],
      ]);
    });
  });
});

describe("the term of the school", () => {
  test("holds the courses of the person alone", async () => {
    await withMoodle({}, async (moodle) => {
      const { ines, tomas } = moodle.accounts;
      const courses = async (token: string, userid: string) => (await call(moodle, token, "core_enrol_get_users_courses", { userid })).map(({ id }: { readonly id: number }) => id);
      expect(await courses(ines.token(), "4")).toEqual([12, 15]);
      expect(await courses(tomas.token(), "7")).toEqual([12]);
      expect(await courses(tomas.token(), "4")).toEqual([]);
      expect(await call(moodle, tomas.token(), "core_course_get_contents", { courseid: "15" })).toMatchObject({ errorcode: "requireloginerror" });
      expect(await call(moodle, tomas.token(), "core_course_get_contents", { courseid: "99" })).toMatchObject({ errorcode: "invalidrecord" });
      expect(await call(moodle, tomas.token(), "mod_assign_get_assignments", { "courseids[0]": "12", "courseids[1]": "15" })).toMatchObject({ courses: [{ id: 12, assignments: [{ id: 31, cmid: 73 }] }], warnings: [{ item: "course", itemid: 15, warningcode: "2" }] });
    });
  });

  test("has one report, which Ines handed in and Tomas still owes", async () => {
    await withMoodle({}, async (moodle) => {
      const { ines, tomas } = moodle.accounts;
      const [handedIn, open] = await Promise.all([ines, tomas].map(({ token }) => call(moodle, token(), "mod_assign_get_submission_status", { assignid: "31" })));
      expect(handedIn).toMatchObject({ lastattempt: { graded: true, submission: { status: "submitted" } }, feedback: { grade: { grade: "87.00000" } } });
      expect(open.lastattempt).toMatchObject({ graded: false, canedit: true });
      expect([open.lastattempt.submission, open.feedback]).toEqual([undefined, undefined]);
      const due = (token: string, words = {}) => call(moodle, token, "core_calendar_get_action_events_by_timesort", words);
      expect(await due(ines.token())).toEqual({ events: [], firstid: null, lastid: null });
      const { events } = await due(tomas.token());
      expect(events).toMatchObject([{ id: 91, eventtype: "due", course: { id: 12 }, action: { actionable: true } }]);
      expect(await due(tomas.token(), { timesortfrom: String(events[0].timesort + 1) })).toMatchObject({ events: [] });
      expect(await due(tomas.token(), { timesortto: String(events[0].timesort - 1) })).toMatchObject({ events: [] });
    });
  });

  test("gives grades to a call that names the person of the token", async () => {
    await withMoodle({}, async (moodle) => {
      const token = moodle.accounts.tomas.token();
      const grades = (words: Readonly<Record<string, string>>) => call(moodle, token, "gradereport_user_get_grade_items", { courseid: "12", ...words });
      expect(await grades({ userid: "7" })).toMatchObject({ usergrades: [{ userid: 7, gradeitems: [{ itemname: "Report on the cell", graderaw: null }, { itemtype: "course" }] }] });
      expect(await grades({})).toMatchObject({ errorcode: "nopermissions" });
      expect(await grades({ userid: "4" })).toMatchObject({ errorcode: "nopermissiontoviewgrades" });
    });
  });

  test("has two announcements, newest first, one page at a time", async () => {
    await withMoodle({}, async (moodle) => {
      const token = moodle.accounts.ines.token();
      expect(await call(moodle, token, "mod_forum_get_forums_by_courses", { "courseids[0]": "12" })).toMatchObject([{ id: 21, type: "news" }]);
      expect(await call(moodle, token, "mod_forum_get_forums_by_courses", { "courseids[0]": "15" })).toEqual([]);
      const subjects = async (words = {}) => (await call(moodle, token, "mod_forum_get_forum_discussions", { forumid: "21", ...words })).discussions.map(({ subject }: { readonly subject: string }) => subject);
      expect(await subjects()).toEqual(["Room of week 2", "Welcome"]);
      expect(await subjects({ page: "1", perpage: "1" })).toEqual(["Welcome"]);
    });
  });
});

describe("a term with a plan of its own", () => {
  test("loses a course that the person leaves, and keeps it for the others", async () => {
    await withMoodle({}, async (moodle) => {
      const { ines, tomas } = moodle.accounts;
      moodle.leaves("ines", 12);
      expect(await call(moodle, ines.token(), "core_enrol_get_users_courses", { userid: "4" })).toMatchObject([{ id: 15 }]);
      expect(await call(moodle, ines.token(), "core_course_get_contents", { courseid: "12" })).toMatchObject({ errorcode: "requireloginerror" });
      expect(await call(moodle, tomas.token(), "core_enrol_get_users_courses", { userid: "7" })).toMatchObject([{ id: 12 }]);
    });
  });

  test("has as many exercises as asked for, and nobody has handed one in", async () => {
    await withMoodle({ exercises: 40 }, async (moodle) => {
      const token = moodle.accounts.ines.token();
      const { courses } = await call(moodle, token, "mod_assign_get_assignments", { "courseids[0]": "12" });
      const ids = new Set(courses[0].assignments.map(({ id }: { readonly id: number }) => id));
      expect(ids.size).toBe(41);
      expect(await call(moodle, token, "mod_assign_get_submission_status", { assignid: "1040" })).toMatchObject({ lastattempt: { graded: false, canedit: true } });
      expect(await call(moodle, token, "mod_assign_get_submission_status", { assignid: "1041" })).toMatchObject({ errorcode: "invalidrecord" });
    });
  });

  test("gives at most 50 events for a call, and the next ones after the last", async () => {
    await withMoodle({ lessons: 201 }, async (moodle) => {
      const events = (words: Readonly<Record<string, string>>) => call(moodle, moodle.accounts.ines.token(), "core_calendar_get_action_events_by_timesort", words);
      const seen = new Set<number>();
      const sizes: Array<number> = [];
      for (let after = "0"; sizes.at(-1) !== 0; ) {
        const { events: page, lastid } = await events({ limitnum: "50", aftereventid: after });
        for (const { id } of page) seen.add(id);
        sizes.push(page.length);
        after = String(lastid);
      }
      expect([sizes, seen.size]).toEqual([[50, 50, 50, 50, 1, 0], 201]);
      expect((await events({})).events).toHaveLength(20);
      expect(await events({ limitnum: "51" })).toMatchObject({ errorcode: "invalidparameter" });
    });
  });

  test("marks a grade as hidden", async () => {
    await withMoodle({ isGradeHidden: true }, async (moodle) => {
      expect(await call(moodle, moodle.accounts.ines.token(), "gradereport_user_get_grade_items", { courseid: "12", userid: "4" })).toMatchObject({ usergrades: [{ gradeitems: [{ id: 731, gradeishidden: true }, { itemtype: "course", gradeishidden: false }] }] });
    });
  });
});

describe("a file of the school", () => {
  test("can be JSON, and comes with its name", async () => {
    await withMoodle({}, async (moodle) => {
      const given = await post(fileAt(moodle, measurements.path), { token: moodle.accounts.ines.token() });
      expect([given.headers.get("content-type"), given.headers.get("content-disposition"), await given.text()]).toEqual(["application/json", 'attachment; filename="cells.json"', measurements.body]);
    });
  });

  test("goes to a person with a token, and an unknown token gets an error of the script", async () => {
    await withMoodle({ folder: "/moodle" }, async (moodle) => {
      const token = moodle.accounts.tomas.token();
      const sections = await call(moodle, token, "core_course_get_contents", { courseid: "12" });
      const address = sections[1].modules[0].contents[0].fileurl;
      expect(address).toBe(`${fileAt(moodle, slides.path)}?forcedownload=1`);
      const given = await post(address, { token });
      expect([given.headers.get("content-type"), await given.text()]).toEqual([slides.type, slides.body]);
      expect(await (await post(address, { token: "none" })).json()).toMatchObject({ errorcode: "invalidtoken" });
      expect(await (await post(address)).json()).toMatchObject({ errorcode: "missingparam" });
      const missing = await post(fileAt(moodle, "/61/mod_resource/content/1/week-9.pdf"), { token });
      expect([missing.status, (await missing.json()).errorcode]).toEqual([404, "filenotfound"]);
    });
  });

  test("can lie at another origin, where the site leads without the token", async () => {
    await withMoodle({}, async (elsewhere) => {
      await withMoodle({ storage: elsewhere.origin }, async (moodle) => {
        const token = moodle.accounts.ines.token();
        const sections = await call(moodle, token, "core_course_get_contents", { courseid: "12" });
        const answer = await post(sections[1].modules[1].contents[0].fileurl, { token });
        expect([answer.status, answer.headers.get("location")]).toEqual([302, `${elsewhere.origin}/microscope.mp4`]);
        expect(elsewhere.asked).toEqual([]);
      });
    });
  });
});
