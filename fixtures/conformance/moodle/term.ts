export interface Person {
  readonly id: number;
  readonly username: string;
  readonly firstname: string;
  readonly lastname: string;
}

export const people = {
  ines: { id: 4, username: "ines.varga", firstname: "Ines", lastname: "Varga" },
  tomas: { id: 7, username: "tomas.brandl", firstname: "Tomas", lastname: "Brandl" },
} as const satisfies Record<string, Person>;

export type PersonKey = keyof typeof people;

const seconds = (date: string) => Date.parse(date) / 1000;

const start = seconds("2031-03-03T08:00:00Z");
const due = seconds("2031-03-14T17:00:00Z");
const handedIn = seconds("2031-03-12T09:30:00Z");
const graded = seconds("2031-03-18T10:00:00Z");
const extended = seconds("2031-03-28T17:00:00Z");

const fullName = ({ firstname, lastname }: Person) => `${firstname} ${lastname}`;

const teacher = { id: 2, name: "Mara Holt" };

interface Course {
  readonly id: number;
  readonly shortname: string;
  readonly fullname: string;
  readonly members: ReadonlyArray<PersonKey>;
}

const biology: Course = { id: 12, shortname: "BIO-1", fullname: "Biology 1", members: ["ines", "tomas"] };
const drawing: Course = { id: 15, shortname: "ART-2", fullname: "Drawing &amp; Print", members: ["ines"] };
const courses = [biology, drawing];

export const slides = { path: "/61/mod_resource/content/1/week-1.pdf", type: "application/pdf", body: "%PDF-1.4 invented slides of week 1" };

export const measurements = { path: "/65/mod_resource/content/1/cells.json", type: "application/json", body: '{"cells":12,"errorcode":"E7"}' };

export const storedElsewhere = { path: "/62/mod_resource/content/1/microscope.mp4", type: "video/mp4" };

const essay = { id: 31, cmid: 73, name: "Report on the cell" };

const news = { id: 21, cmid: 70 };

const fileOf = (site: string, { path, type }: { readonly path: string; readonly type: string }, size: number) => ({
  filename: path.slice(path.lastIndexOf("/") + 1),
  filepath: "/",
  filesize: size,
  fileurl: `${site}/webservice/pluginfile.php${path}?forcedownload=1`,
  timemodified: start,
  mimetype: type,
});

const contentOf = (file: object) => ({ type: "file", ...file, timecreated: start, sortorder: 1, userid: teacher.id, author: teacher.name, license: "unknown" });

const moduleOf = (site: string, id: number, name: string, modname: string, purpose: string, more: object = {}) => ({
  id,
  url: `${site}/mod/${modname}/view.php?id=${id}`,
  name,
  instance: id - 40,
  contextid: id - 10,
  visible: 1,
  uservisible: true,
  visibleoncoursepage: 1,
  modicon: `${site}/theme/image.php/boost/${modname}/1/monologo?filtericon=1`,
  modname,
  purpose,
  branded: false,
  modplural: `${modname}s`,
  indent: 0,
  noviewlink: false,
  completion: 0,
  dates: [],
  ...more,
});

const generated = (fileurl: string | null, name: string) => ({ type: fileurl === null ? "content" : "file", filename: name, filepath: "/", filesize: 0, fileurl, timecreated: null, timemodified: start, sortorder: 1, userid: null, author: null, license: null });

const generatedAt = (site: string, path: string) => generated(`${site}/webservice/pluginfile.php${path}`, "index.html");

const sectionsOf = (site: string, course: Course, isFiltered: boolean) => {
  const section = (number: number, name: string, modules: ReadonlyArray<object>) => ({ id: course.id * 10 + number, name, visible: 1, summary: "", summaryformat: 1, section: number, hiddenbynumsections: 0, uservisible: true, modules });
  if (course !== biology) return [section(0, "General", [])];
  return [
    section(0, "General", [moduleOf(site, news.cmid, "Announcements", "forum", "collaboration", { instance: news.id })]),
    section(1, isFiltered ? "Week 1" : "Week 1Woche 1", [
      moduleOf(site, 71, "Slides of week 1", "resource", "content", { contents: [contentOf(fileOf(site, slides, slides.body.length))] }),
      moduleOf(site, 72, "Film of the microscope", "resource", "content", { contents: [contentOf({ ...fileOf(site, storedElsewhere, 0), isexternalfile: true, repositorytype: "dropbox" })] }),
      moduleOf(site, essay.cmid, essay.name, "assign", "assessment", { instance: essay.id, dates: [{ label: "Due:", timestamp: due, dataid: "duedate" }] }),
      moduleOf(site, 74, "Atlas of cells", "url", "content", { contents: [{ type: "url", filename: "Atlas of cells", filepath: null, filesize: 0, fileurl: "https://atlas.norvale.example/cells", timecreated: null, timemodified: start, sortorder: null, userid: null, author: null, license: null }] }),
      moduleOf(site, 75, "Measured cells", "resource", "content", { contents: [contentOf(fileOf(site, measurements, measurements.body.length))] }),
      moduleOf(site, 76, "How to draw a cell", "page", "content", { contents: [generatedAt(site, "/66/mod_page/content/index.html")] }),
      moduleOf(site, 77, "Book of cells", "book", "content", { contents: [{ ...generated(null, "structure"), content: '[{"title":"One","href":"5/index.html","level":0,"hidden":"0","subitems":[]}]' }, generatedAt(site, "/67/mod_book/chapter/5/index.html")] }),
    ]),
  ];
};

const assignment = {
  id: essay.id,
  cmid: essay.cmid,
  course: biology.id,
  name: essay.name,
  nosubmissions: 0,
  submissiondrafts: 0,
  sendnotifications: 0,
  sendlatenotifications: 0,
  sendstudentnotifications: 1,
  duedate: due,
  allowsubmissionsfromdate: start,
  grade: 100,
  timemodified: start,
  completionsubmit: 0,
  cutoffdate: 0,
  gradingduedate: 0,
  teamsubmission: 0,
  requireallteammemberssubmit: 0,
  teamsubmissiongroupingid: 0,
  blindmarking: 0,
  hidegrader: 0,
  revealidentities: 0,
  attemptreopenmethod: "none",
  maxattempts: -1,
  markingworkflow: 0,
  markingallocation: 0,
  markinganonymous: 0,
  requiresubmissionstatement: 0,
  configs: [{ plugin: "file", subtype: "assignsubmission", name: "enabled", value: "1" }],
  intro: "<p>Describe one cell on two pages.</p>",
  introformat: 1,
  introfiles: [],
  introattachments: [],
};

const exercises = (count: number) => Array.from({ length: count }, (_, at) => ({ ...assignment, id: 1001 + at, cmid: 2001 + at, name: `Exercise ${at + 1}`, duedate: due + (at + 1) * 86_400 }));

const eventOf = (site: string) => ({
  id: 91,
  name: `${essay.name} is due`,
  description: assignment.intro,
  descriptionformat: 1,
  location: "",
  categoryid: null,
  groupid: null,
  userid: null,
  repeatid: null,
  eventcount: null,
  component: "mod_assign",
  modulename: "assign",
  activityname: essay.name,
  activitystr: "Assignment is due",
  instance: essay.cmid,
  eventtype: "due",
  timestart: due,
  timeduration: 0,
  timesort: due,
  timeusermidnight: seconds("2031-03-14T00:00:00Z"),
  visible: 1,
  timemodified: start,
  overdue: false,
  icon: { key: "monologo", component: "assign", alttext: "Activity event", iconurl: `${site}/theme/image.php/boost/assign/1/monologo?filtericon=1`, iconclass: "" },
  course: { ...summaryOf(biology), fullnamedisplay: biology.fullname, viewurl: `${site}/course/view.php?id=${biology.id}`, courseimage: "", hasprogress: false, isfavourite: false, hidden: false, showshortname: false, coursecategory: "Science" },
  subscription: { displayeventsource: false },
  canedit: false,
  candelete: false,
  deleteurl: `${site}/calendar/managesubscriptions.php?id=91`,
  editurl: `${site}/course/mod.php?update=${essay.cmid}&return=true`,
  viewurl: `${site}/calendar/view.php?view=day&course=${biology.id}&time=${due}#event_91`,
  formattedtime: `<a href="${site}/calendar/view.php?view=day&amp;time=${due}">Friday, 14 March</a>, 5:00 PM`,
  formattedlocation: "",
  isactionevent: true,
  iscourseevent: false,
  iscategoryevent: false,
  groupname: null,
  normalisedeventtype: "course",
  normalisedeventtypetext: "Course event",
  action: { name: "Add submission", url: `${site}/mod/assign/view.php?id=${essay.cmid}&action=editsubmission`, itemcount: 1, actionable: true, showitemcount: false },
  purpose: "assessment",
  branded: false,
  url: `${site}/mod/assign/view.php?id=${essay.cmid}`,
});

const lessonsOf = (site: string, count: number) =>
  Array.from({ length: count }, (_, at) => {
    const timesort = due + Math.ceil((at + 1) / 2) * 3600;
    return { ...eventOf(site), id: 3001 + at, name: `Lesson ${at + 1} opens`, modulename: "lesson", component: "mod_lesson", eventtype: "open", timestart: timesort, timesort };
  });

const summaryOf = (course: Course) => ({ id: course.id, fullname: course.fullname, shortname: course.shortname, idnumber: "", summary: "", summaryformat: 1, startdate: start, enddate: 0, visible: true, showactivitydates: true, showcompletionconditions: true });

const hasHandedIn = ({ id }: Person) => id === people.ines.id;

const attemptOf = (id: number, status: "submitted" | "draft", userid: number) => ({ id: 5000 + id, userid, attemptnumber: 0, timecreated: handedIn, timemodified: handedIn, timestarted: null, status, groupid: userid === 0 ? 8 : 0, assignment: id, latest: 1, plugins: [] });

const variants: Readonly<Record<number, (person: Person) => object>> = {
  1001: () => ({ teamsubmission: attemptOf(1001, "submitted", 0), submissiongroup: 8 }),
  1002: () => ({ extensionduedate: extended }),
  1003: ({ id }) => ({ submission: attemptOf(1003, "draft", id) }),
};

const exerciseStatusOf = (id: number, person: Person) => ({
  lastattempt: { submissiongroupmemberswhoneedtosubmit: [], submissionsenabled: true, locked: false, graded: false, canedit: true, caneditowner: true, cansubmit: false, extensionduedate: 0, timelimit: 0, blindmarking: false, gradingstatus: "notgraded", usergroups: [], ...variants[id]?.(person) },
  assignmentdata: { attachments: { intro: [] } },
  warnings: [],
});

const statusOf = (site: string, person: Person) => ({
  lastattempt: {
    ...(hasHandedIn(person)
      ? {
          submission: {
            id: 501,
            userid: person.id,
            attemptnumber: 0,
            timecreated: handedIn,
            timemodified: handedIn,
            timestarted: null,
            status: "submitted",
            groupid: 0,
            assignment: essay.id,
            latest: 1,
            plugins: [{ type: "file", name: "File submissions", fileareas: [{ area: "submission_files", files: [fileOf(site, { path: "/63/assignsubmission_file/submission_files/501/cell.pdf", type: "application/pdf" }, 2048)] }] }],
          },
        }
      : {}),
    submissiongroupmemberswhoneedtosubmit: [],
    submissionsenabled: true,
    locked: false,
    graded: hasHandedIn(person),
    canedit: !hasHandedIn(person),
    caneditowner: true,
    cansubmit: false,
    extensionduedate: 0,
    timelimit: 0,
    blindmarking: false,
    gradingstatus: hasHandedIn(person) ? "graded" : "notgraded",
    usergroups: [],
  },
  ...(hasHandedIn(person)
    ? {
        feedback: {
          grade: { id: 601, assignment: essay.id, userid: person.id, attemptnumber: 0, timecreated: graded, timemodified: graded, grader: teacher.id, grade: "87.00000" },
          gradefordisplay: "87.00&nbsp;/&nbsp;100.00",
          gradeddate: graded,
          plugins: [{ type: "comments", name: "Feedback comments", fileareas: [], editorfields: [{ name: "comments", description: "Feedback comments", text: "<p>Clear drawing.</p>", format: 1 }] }],
        },
      }
    : {}),
  assignmentdata: { attachments: { intro: [] } },
  warnings: [],
});

const gradeItem = (more: object) => ({ outcomeid: null, scaleid: null, locked: null, gradehiddenbydate: false, gradeneedsupdate: false, gradeishidden: false, gradeislocked: null, gradeisoverridden: null, grademin: 0, grademax: 100, rangeformatted: "0&ndash;100", feedback: "", feedbackformat: 0, ...more });

const gradesOf = (person: Person, course: Course, gradeishidden: boolean) => {
  const grade = hasHandedIn(person) && course === biology ? { graderaw: 87, gradedatesubmitted: handedIn, gradedategraded: graded, gradeformatted: `<i class="icon fa fa-check" title="Pass"></i>87.00`, percentageformatted: "87.00 %", feedback: "<p>Clear drawing.</p>", feedbackformat: 1 } : { graderaw: null, gradedatesubmitted: null, gradedategraded: null, gradeformatted: "-", percentageformatted: "-" };
  const shown = gradeishidden ? { ...grade, graderaw: null, gradeformatted: "-", percentageformatted: "-" } : grade;
  return {
    usergrades: [
      {
        courseid: course.id,
        courseidnumber: "",
        userid: person.id,
        userfullname: fullName(person),
        useridnumber: "",
        maxdepth: 2,
        gradeitems: [
          ...(course === biology ? [gradeItem({ id: 731, itemname: essay.name, itemtype: "mod", itemmodule: "assign", iteminstance: essay.id, itemnumber: 0, idnumber: "", categoryid: 8, cmid: essay.cmid, weightraw: 1, weightformatted: "100.00 %", ...shown, gradeishidden })] : []),
          gradeItem({ id: 700 + course.id, itemname: null, itemtype: "course", itemmodule: null, iteminstance: 8, itemnumber: null, idnumber: null, categoryid: null, ...grade }),
        ],
      },
    ],
    warnings: [],
  };
};

const forum = {
  id: news.id,
  course: biology.id,
  type: "news",
  name: "Announcements",
  intro: "",
  introformat: 1,
  introfiles: [],
  duedate: 0,
  cutoffdate: 0,
  assessed: 0,
  assesstimestart: 0,
  assesstimefinish: 0,
  scale: 0,
  grade_forum: 0,
  grade_forum_notify: 0,
  maxbytes: 0,
  maxattachments: 1,
  forcesubscribe: 1,
  trackingtype: 1,
  rsstype: 0,
  rssarticles: 0,
  timemodified: start,
  warnafter: 0,
  blockafter: 0,
  blockperiod: 0,
  completiondiscussions: 0,
  completionreplies: 0,
  completionposts: 0,
  cmid: news.cmid,
  numdiscussions: 2,
  cancreatediscussions: false,
  lockdiscussionafter: 0,
  istracked: true,
  unreadpostscount: 0,
};

const moreForums = (count: number) => Array.from({ length: count }, (_, at) => ({ ...forum, id: 101 + at, cmid: 171 + at, name: `News ${at + 1}` }));

const discussionsOf = (site: string) =>
  [
    { id: 802, discussion: 42, subject: "Room of week 2", message: "<p>We meet in room 4.</p>", at: start + 86_400, pinned: false },
    { id: 801, discussion: 41, subject: "Welcome", message: "<p>Bring a pencil.</p>", at: start, pinned: true },
  ].map(({ id, discussion, subject, message, at, pinned }) => ({
    id,
    name: subject,
    groupid: -1,
    timemodified: at,
    usermodified: teacher.id,
    timestart: 0,
    timeend: 0,
    discussion,
    parent: 0,
    userid: teacher.id,
    created: at,
    modified: at,
    mailed: 1,
    subject,
    message,
    messageformat: 1,
    messagetrust: 0,
    attachment: pinned ? "1" : "",
    ...(pinned ? { attachments: [fileOf(site, { path: `/64/mod_forum/attachment/${id}/pencils.pdf`, type: "application/pdf" }, 512)] } : {}),
    totalscore: 0,
    mailnow: 0,
    userfullname: teacher.name,
    usermodifiedfullname: teacher.name,
    userpictureurl: `${site}/theme/image.php/boost/core/1/u/f1`,
    usermodifiedpictureurl: `${site}/theme/image.php/boost/core/1/u/f1`,
    numreplies: 0,
    numunread: 0,
    pinned,
    locked: false,
    starred: false,
    canreply: false,
    canlock: false,
    canfavourite: true,
  }));

export const demands = { policy: "sitepolicynotagreed", "new password": "forcepasswordchangenotice", profile: "usernotfullysetup" } as const;

export type Demand = keyof typeof demands;

const limitError = "Limit must be between 1 and 50 (inclusive)";

export class Refused {
  constructor(readonly errorcode: "requireloginerror" | "invalidrecord" | "nopermissions" | "nopermissiontoviewgrades" | "errorcoursecontextnotvalid" | (typeof demands)[Demand] | typeof limitError) {}
}

export interface Words {
  readonly number: (name: string) => number | undefined;
  readonly numbers: (name: string) => ReadonlyArray<number>;
  readonly isFiltered: boolean;
}

export interface Term {
  readonly exercises: number;
  readonly lessons: number;
  readonly isGradeHidden: boolean;
  readonly forums: number;
  readonly left: ReadonlySet<string>;
  readonly demanded: ReadonlyMap<number, Demand>;
}

type Operation = (site: string, person: Person, words: Words, term: Term) => object;

export const membership = (person: number, course: number) => `${person} in ${course}`;

const coursesOf = (person: Person, { left, demanded }: Term) => courses.filter(({ id, members }) => !demanded.has(person.id) && members.some((key) => people[key].id === person.id) && !left.has(membership(person.id, id)));

const chosen = (person: Person, ids: ReadonlyArray<number>, term: Term) => {
  const own = coursesOf(person, term);
  return { found: ids.length === 0 ? own : own.filter(({ id }) => ids.includes(id)), warnings: ids.filter((id) => !own.some((course) => course.id === id)).map((itemid) => ({ item: "course", itemid, warningcode: "2", message: "User is not enrolled or does not have requested capability" })) };
};

const demandOn = (person: Person, { demanded }: Term) => {
  const demand = demanded.get(person.id);
  return demand === undefined ? undefined : new Refused(demands[demand]);
};

const enrolledIn = (person: Person, id: number | undefined, term: Term) => coursesOf(person, term).find((course) => course.id === id) ?? (courses.every((course) => course.id !== id) ? new Refused("invalidrecord") : (demandOn(person, term) ?? new Refused("requireloginerror")));

const page = <A>(all: ReadonlyArray<A>, words: Words) => {
  const size = words.number("perpage") ?? 0;
  return size === 0 ? all : all.slice((words.number("page") ?? 0) * size, ((words.number("page") ?? 0) + 1) * size);
};

export const operations = {
  core_enrol_get_users_courses: (_, person, words, term) =>
    words.number("userid") === person.id ? coursesOf(person, term).map((course) => ({ ...summaryOf(course), visible: 1, displayname: course.fullname, format: "topics", showgrades: true, lang: "", enablecompletion: true, category: 3, progress: null, completed: false, marker: 0, lastaccess: start, isfavourite: false, hidden: false, overviewfiles: [], timemodified: start })) : [],
  core_course_get_contents: (site, person, words, term) => {
    const course = enrolledIn(person, words.number("courseid"), term);
    if (course instanceof Refused) return course.errorcode === "invalidrecord" ? course : new Refused("errorcoursecontextnotvalid");
    return sectionsOf(site, course, words.isFiltered);
  },
  core_calendar_get_action_events_by_timesort: (site, person, words, term) => {
    const refused = demandOn(person, term);
    if (refused !== undefined) return refused;
    const limit = words.number("limitnum") ?? 20;
    if (limit < 1 || limit > 50) return new Refused(limitError);
    const planned = [...(hasHandedIn(person) ? [] : [eventOf(site)]), ...lessonsOf(site, term.lessons)];
    const from = planned.findIndex(({ id }) => id === words.number("aftereventid")) + 1;
    const events = planned
      .slice(from)
      .filter(({ timesort }) => timesort >= (words.number("timesortfrom") ?? 0) && timesort <= (words.number("timesortto") ?? Infinity))
      .slice(0, limit);
    return { events, firstid: events.at(0)?.id ?? null, lastid: events.at(-1)?.id ?? null };
  },
  mod_assign_get_assignments: (_, person, words, term) => {
    const { found, warnings } = chosen(person, words.numbers("courseids"), term);
    return { courses: found.map((course) => ({ id: course.id, fullname: course.fullname, shortname: course.shortname, timemodified: start, assignments: course === biology ? [assignment, ...exercises(term.exercises)] : [] })), warnings };
  },
  mod_assign_get_submission_status: (site, person, words, term) => {
    const refused = demandOn(person, term);
    if (refused !== undefined) return refused;
    const asked = words.number("assignid") ?? 0;
    if (asked === essay.id) return statusOf(site, person);
    return exercises(term.exercises).some(({ id }) => id === asked) ? exerciseStatusOf(asked, person) : new Refused("invalidrecord");
  },
  gradereport_user_get_grade_items: (_, person, words, term) => {
    const course = enrolledIn(person, words.number("courseid"), term);
    if (course instanceof Refused) return course;
    const of = words.number("userid") ?? 0;
    return of === person.id ? gradesOf(person, course, term.isGradeHidden) : new Refused(of === 0 ? "nopermissions" : "nopermissiontoviewgrades");
  },
  mod_forum_get_forums_by_courses: (_, person, words, term) => (chosen(person, words.numbers("courseids"), term).found.includes(biology) ? [forum, ...moreForums(term.forums)] : []),
  mod_forum_get_forum_discussions: (site, person, words, term) => {
    const refused = demandOn(person, term);
    if (refused !== undefined) return refused;
    const asked = words.number("forumid") ?? 0;
    if (asked === news.id) return { discussions: page(discussionsOf(site), words), warnings: [] };
    return moreForums(term.forums).some(({ id }) => id === asked) ? { discussions: page(discussionsOf(site).slice(0, 1).map((one) => ({ ...one, id: 8000 + asked, discussion: 4000 + asked })), words), warnings: [] } : new Refused("invalidrecord");
  },
} as const satisfies Record<string, Operation>;

export type OperationName = keyof typeof operations;

export const isOperation = (name: string): name is OperationName => Object.hasOwn(operations, name);

export const siteInfoOf = (site: string, name: string, person: Person, fileKey: string, functions: ReadonlyArray<string>) => ({
  sitename: name,
  username: person.username,
  firstname: person.firstname,
  lastname: person.lastname,
  fullname: fullName(person),
  lang: "en",
  userid: person.id,
  siteurl: site,
  userpictureurl: `${site}/theme/image.php/boost/core/1/u/f1`,
  functions: functions.map((of) => ({ name: of, version: "2024100700" })),
  downloadfiles: 1,
  uploadfiles: 1,
  release: "4.5.1 (Build: 20241202)",
  version: "2024100701",
  mobilecssurl: "",
  advancedfeatures: [{ name: "enablecompletion", value: 1 }],
  usercanmanageownfiles: true,
  userquota: 104_857_600,
  usermaxuploadfilesize: 104_857_600,
  userhomepage: 1,
  userprivateaccesskey: fileKey,
  siteid: 1,
  sitecalendartype: "gregorian",
  usercalendartype: "gregorian",
  userissiteadmin: false,
  theme: "boost",
  limitconcurrentlogins: 0,
  policyagreed: 1,
});
