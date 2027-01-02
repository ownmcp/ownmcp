import { escaped } from "./reading.ts";
import { siteVersion, versionHeader } from "./strict.ts";

export const memberCookie = "member";

export const crossingsQuery = "9c41f07be2d85a36c0f1b7e4d2a95836ef07c4b1a8d23e6579b0c8f4e1d6a372";

export const deskHeader = "x-desk";

export const deskValue = "K7Q2M9XA";

export type Order = { readonly show: string } | { readonly reuse: true } | { readonly leave: true };

const common = (strict: boolean) => `
const at = (selector) => document.querySelector(selector);
const made = (name, text, more = {}) => Object.assign(document.createElement(name), { textContent: text }, more);
const tell = (text) => { at("#notice").textContent = text; };
const leave = (path) => {
  location.replace(path + "?" + new URLSearchParams({ to: location.pathname + location.search }));
  return new Promise(() => {});
};
const answered = async (path, options) => {
  try {
    return await fetch(path, options);
  } catch {
    tell("There is no connection. The page goes on once it is back.");
    await new Promise((resolve) => (navigator.onLine ? setTimeout(resolve, 500) : addEventListener("online", resolve, { once: true })));
    return answered(path, options);
  }
};
const ask = async (path, headers = {}) => {
  const answer = await answered(path, { headers: { ${strict ? `"${versionHeader}": "${siteVersion}", ` : ""}...headers } });
  const body = await answer.json();
  if (answer.status === 401) return leave("/sign-in");
  if (body.error === "person-check") return leave("/check");
  const after = answer.headers.get("retry-after");
  tell(answer.status === 429 ? (after === null ? "You are asking too often." : "You are asking too often. Please wait " + after + " seconds.") : (body.notice ?? ""));
  return answer.ok && body.notice === undefined ? body : undefined;
};`;

const updates = `
const follow = (does) => {
  const source = new EventSource("/updates");
  source.addEventListener("message", async ({ data }) => {
    const { number, order } = JSON.parse(data);
    const [name] = Object.keys(order);
    if (!Object.hasOwn(does, name)) return;
    await does[name](order[name]);
    await fetch("/updates/done?number=" + number, { method: "POST" });
    if (name === "leave") void leave("/sign-in");
  });
};
const forget = () => { document.cookie = "${memberCookie}=; path=/; max-age=0"; };`;

const notice = `<p id="notice" role="status"></p>`;

const choices = (values: readonly string[]) => values.map((value) => `<option>${escaped(value)}</option>`).join("");

export const crossingsPage = (strict: boolean, harbours: readonly string[], days: readonly string[], board: string) => `<h1>Crossings</h1>
<form id="search"><label>From <select name="from">${choices(harbours)}</select></label> <label>Day <select name="day">${choices(days)}</select></label> <button>Search</button></form>${notice}
<table id="crossings"></table><h2>Today</h2><img src="${board}" alt="The board at the pier"><script>${common(strict)}
at("#search").addEventListener("submit", async (event) => {
  event.preventDefault();
  const csrf = /(?:^|; )csrf="?([^";]*)/.exec(document.cookie)?.[1] ?? "";
  const found = await ask("/api/crossings?" + new URLSearchParams({ query: "${crossingsQuery}", ...Object.fromEntries(new FormData(event.target)) }), { "x-csrf-token": csrf });
  if (found === undefined) return;
  if (found.crossings.length === 0) tell("No ferry leaves on this day.");
  at("#crossings").replaceChildren(...found.crossings.map(({ departs, to, arrives, ship }) => {
    const row = made("tr", "");
    row.append(...[departs, to, arrives, ship].map((text) => made("td", text)));
    return row;
  }));
});
</script>`;

export const harboursPage = (strict: boolean) => `<style>#offices li { width: 320px; padding: 8px } [role=menu] { display: inline-block; margin-left: 16px }</style>
<h1>Harbour offices</h1>${notice}<ul id="offices"></ul><p id="phone"></p><script>${common(strict)}
const menuOf = (id) => {
  const menu = made("div", "", { role: "menu" });
  const entry = made("button", "Phone number", { type: "button", role: "menuitem" });
  entry.addEventListener("click", async () => {
    const office = await ask("/api/harbours/" + id);
    if (office !== undefined) at("#phone").textContent = office.name + ": " + office.phone;
  });
  menu.append(entry);
  return menu;
};
const list = async () => {
  const { harbours } = await ask("/api/harbours");
  at("#offices").replaceChildren(...harbours.map(({ id, name }) => {
    const row = made("li", "");
    row.append(made("span", name));
    row.addEventListener("mouseenter", () => row.append(menuOf(id)));
    row.addEventListener("mouseleave", () => row.querySelector("[role=menu]")?.remove());
    return row;
  }));
};
void list();
</script>`;

export const parcelsPage = (strict: boolean) => `<h1>Parcels</h1><form id="search"><label>Number <input name="number" placeholder="HX-0000"></label> <button>Find</button></form>${notice}<p id="parcel"></p><script>${common(strict)}
at("#search").addEventListener("submit", async (event) => {
  event.preventDefault();
  const number = new FormData(event.target).get("number").trim();
  const parcel = await ask("/api/parcels/" + encodeURIComponent(number), { "${deskHeader}": "${deskValue}" });
  at("#parcel").textContent = parcel === undefined ? "Nobody knows a parcel with this number." : parcel.id + ": " + parcel.place + ", arrives on " + parcel.due;
});
</script>`;

export const savedPage = (strict: boolean) => `<h1>Saved jobs</h1><button id="reload" type="button">Reload the list</button>${notice}<ul id="saved"></ul><script>${common(strict)}${updates}
const list = async () => {
  const { jobs } = await ask("/api/saved");
  if (jobs.length === 0) tell("You have saved no job.");
  at("#saved").replaceChildren(...jobs.map(({ id, name, headline }) => {
    const row = made("li", "");
    row.append(made("a", name, { href: "/reading/jobs/" + id }), made("p", headline));
    return row;
  }));
};
at("#reload").addEventListener("click", list);
follow({ leave: forget });
void list();
</script>`;

export const signInPage = `<h1>Sign in to the Board</h1><form id="sign-in"><label>Password <input type="password" name="password" autocomplete="off"></label> <button>Sign in</button></form><script>
document.querySelector("#sign-in").addEventListener("submit", async (event) => {
  event.preventDefault();
  const password = new FormData(event.target).get("password");
  const answer = await fetch("/session", { method: "POST", body: JSON.stringify({ account: "a", password }) });
  await answer.text();
  if (answer.ok) location.reload();
});
</script>`;

export const checkPage = `<h1>One moment</h1><p>The Board wants to know whether a person is here.</p><form method="post"><button>I am here</button></form>`;

export const picturePage = `<h1>Picture of the day</h1><img alt="The picture of the day"><script>
const show = async () => {
  const answer = await fetch("/picture/today");
  document.querySelector("img").src = URL.createObjectURL(await answer.blob());
};
void show();
</script>`;

export const codePage = `<h1>Enter your code</h1><img src="/code/picture" alt="The picture that you chose"><form method="post"><label>Code <input name="code" inputmode="numeric" autocomplete="one-time-code"></label> <button>Confirm</button></form>`;

export const messagesPage = (strict: boolean, opened: string) => `<style>#conversations { width: 320px; padding: 0; list-style: none } #conversations a { display: block; padding: 8px } #conversations span { display: block } main { position: absolute; left: 380px; top: 16px }</style>
<h1>Messages</h1><ul id="conversations"></ul><button id="more" type="button" hidden>More conversations</button>${notice}
<main><h2 id="peer">No conversation is open</h2><button id="older" type="button" hidden>Older messages</button><ol id="messages"></ol></main><script>${common(strict)}${updates}
let open = ${JSON.stringify(opened)};
let [next, older] = ["0", null];
const pressed = (control, row = "") => fetch("/messages/pressed?" + new URLSearchParams({ control, row, open }), { method: "POST", keepalive: true });
const lineOf = ({ author, text, sentAt }) => {
  const line = made("li", "");
  line.append(made("strong", author?.name ?? "Somebody"), " ", made("time", sentAt.slice(0, 16).replace("T", " "), { dateTime: sentAt }), made("p", text));
  return line;
};
const show = async (id) => {
  const page = await ask("/api/conversations/" + id + "/newest");
  if (page === undefined) return false;
  open = id;
  older = page.older;
  at("#peer").textContent = page.conversation.peer;
  at("#messages").replaceChildren(...page.messages.map(lineOf));
  at("#older").hidden = older === null;
  return true;
};
const go = async (id) => {
  if (await show(id)) history.pushState(null, "", "/messages/" + id);
};
const rowOf = ({ id, peer, last }) => {
  const row = made("li", "");
  const link = made("a", "", { href: "/messages/" + id });
  link.append(made("strong", peer), made("span", last));
  row.append(link);
  return row;
};
const idIn = (link) => link.getAttribute("href").split("/").at(-1);
const more = async () => {
  const page = await ask("/api/conversations?view=rows&limit=4&cursor=" + next);
  if (page !== undefined) {
    at("#conversations").append(...page.items.map(rowOf));
    next = page.next;
  }
  at("#more").hidden = next === null;
};
at("#conversations").addEventListener("click", (event) => {
  const link = event.target.closest("a");
  if (link === null) return;
  event.preventDefault();
  void pressed("row", idIn(link));
  void go(idIn(link));
});
at("#more").addEventListener("click", more);
at("#older").addEventListener("click", async () => {
  const [id, before] = [open, older];
  const page = await ask("/api/conversations/" + id + "/newest?before=" + before);
  if (page === undefined || id !== open || before !== older) return;
  older = page.older;
  at("#messages").prepend(...page.messages.map(lineOf));
  at("#older").hidden = older === null;
});
addEventListener("popstate", () => {
  const id = location.pathname.split("/")[2];
  if (id === undefined) location.reload();
  else void show(id);
});
const reuse = () => {
  const links = [...document.querySelectorAll("#conversations a")];
  const first = links.find((link, index) => links.slice(index + 1).some((other) => other.textContent === link.textContent));
  const second = links.find((link) => link !== first && link.textContent === first?.textContent);
  if (second === undefined) return;
  first.href = second.getAttribute("href");
  second.closest("li").remove();
};
const start = async () => {
  await more();
  if (open !== "") await show(open);
  follow({ leave: forget, reuse, show: go });
};
void start();
</script>`;
