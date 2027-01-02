const cue = `const cue = (name) => new Promise((resolve) => {
  const waiting = new EventSource("/stalled/" + name + "?as=events&begun&once");
  waiting.addEventListener("message", () => {
    waiting.close();
    resolve();
  });
});`;

const leavingMillis = 200;

export const movingButton = `<style>
@keyframes leaving { to { opacity: 0; transform: translateX(200px) } }
.leaving { animation: leaving ${leavingMillis}ms forwards }
</style>
<section><button id="save">Save</button><button>Share</button></section>
<section id="elsewhere" style="margin-top: 300px"><p>Further down</p></section><script>
${cue}
document.addEventListener("click", ({ target }) => target.closest("#save") !== null && fetch("/controls/saved", { method: "POST" }).then((response) => response.text()));
const move = async () => {
  await cue("leaves");
  const button = document.querySelector("#save");
  const next = button.cloneNode(true);
  button.className = "leaving";
  await new Promise((resolve) => setTimeout(resolve, ${leavingMillis}));
  button.remove();
  await cue("returns");
  document.querySelector("#elsewhere").append(next);
};
move();
</script>`;

const steps = (step: number, shown: string, stop: string) => `<h1>Step <span id="step">${step}</span></h1><div id="place"></div><script>
${cue}
const [step, place] = [document.querySelector("#step"), document.querySelector("#place")];
const showButtons = () => {
  place.innerHTML = '<button id="next">Next step</button>';
};
place.addEventListener("click", async ({ target }) => {
  if (target.id !== "next") return;
  const answer = await fetch("/session");
  await answer.text();
  if (!answer.ok) return;
  const address = new URL(location.href);
  step.textContent = Number(step.textContent) + 1;
  address.searchParams.set("step", step.textContent);
  history.replaceState(null, "", address);
});
${stop}
${shown}();
</script>`;

const passwordForm = `<form id="sign-in"><label>Password <input type="password" name="password"></label><button>Sign in</button></form>`;

const signInHere = `const showForm = () => {
  place.innerHTML = '${passwordForm}';
};
place.addEventListener("submit", async (event) => {
  event.preventDefault();
  const answer = await fetch("/session", { method: "POST", body: JSON.stringify({ account: "a" }) });
  await answer.text();
  if (answer.ok) showButtons();
});`;

const signInAt = (origin: string) => `const showForm = () => {
  const back = location.origin + "/login/finish?" + new URLSearchParams({ to: location.pathname + location.search });
  place.innerHTML = '<a id="sign-in">Sign in at another site</a>';
  document.querySelector("#sign-in").href = "${origin}/unsteady/sign-in?" + new URLSearchParams({ back });
};`;

export const signInElsewhere = `<h1>Sign in at another site</h1>${passwordForm}<script>
document.querySelector("#sign-in").addEventListener("submit", (event) => {
  event.preventDefault();
  location.href = new URLSearchParams(location.search).get("back");
});
</script>`;

export const lateSignIn = (step: number, isSignedIn: boolean, elsewhere: string | undefined) =>
  steps(
    step,
    isSignedIn ? "showButtons" : "showForm",
    `${elsewhere === undefined ? signInHere : signInAt(elsewhere)}
const signOut = async () => {
  await cue("signs-out");
  await fetch("/session", { method: "DELETE" });
  place.replaceChildren();
  await cue("form");
  showForm();
};
signOut();`,
  );

const postsShown = 3;

const postsAfter = (from: number) => Array.from({ length: postsShown }, (_, index) => `Post ${from + index + 1}`);

export const morePosts = (from: number) => ({ posts: postsAfter(from) });

export const askedTooOften = (seconds: number) => `You are asking too often. Try again in ${seconds} ${seconds === 1 ? "second" : "seconds"}.`;

export const postList = `<h1>Posts</h1><ul id="posts">${postsAfter(0).map((post) => `<li>${post}</li>`).join("")}</ul><p id="notice"></p><button id="more">Show more</button><script>
const [list, notice] = [document.querySelector("#posts"), document.querySelector("#notice")];
const nextPosts = async (wasOffline = false) => {
  try {
    return await fetch("/unsteady/posts/more?from=" + list.children.length);
  } catch (failure) {
    if (navigator.onLine && !wasOffline) throw failure;
    notice.textContent = "You are offline. The next posts come once the network is back.";
    await new Promise((resolve) => (navigator.onLine ? setTimeout(resolve, 250) : addEventListener("online", resolve, { once: true })));
    return nextPosts(true);
  }
};
document.querySelector("#more").addEventListener("click", async () => {
  const answer = await nextPosts();
  if (!answer.ok) return;
  const { posts, notice: text = "" } = await answer.json();
  notice.textContent = text;
  for (const post of posts) list.append(Object.assign(document.createElement("li"), { textContent: post }));
});
</script>`;

export const newTabLink = `<a id="open" href="/next" target="_blank">Open the next page in a new tab</a>`;

export const codeHeader = "x-otp";

export const oneTimeCode = "482913";

const joined = (text: string, at: number) => `[${JSON.stringify(text.slice(0, at))}, ${JSON.stringify(text.slice(at))}].join("")`;

export const codeButton = `<button id="confirm">Confirm</button><p id="answer"></p><script>
document.querySelector("#confirm").addEventListener("click", async () => {
  const answer = await fetch("/unsteady/code", { method: "POST", headers: { [${joined(codeHeader, 3)}]: ${joined(oneTimeCode, 3)} } });
  await answer.text();
  document.querySelector("#answer").textContent = answer.ok ? "Confirmed" : "Refused";
});
</script>`;

export const checkCookie = "person-check";

export const personCheck = (step: number, isAsked: boolean) =>
  steps(
    step,
    isAsked ? "showCheck" : "showButtons",
    `const showCheck = () => {
  place.innerHTML = '<p>Are you a person?</p><button id="person">I am a person</button>';
};
place.addEventListener("click", ({ target }) => {
  if (target.id !== "person") return;
  document.cookie = "${checkCookie}=; path=/; max-age=0";
  showButtons();
});
const check = async () => {
  await cue("check");
  document.cookie = "${checkCookie}=asked; path=/";
  showCheck();
};
check();`,
  );

export const liveMessages = `<h1>Messages</h1><ul id="messages"></ul><script>
const socket = new WebSocket(location.origin.replace("http", "ws") + "/api/socket?after=0");
socket.addEventListener("message", ({ data }) => {
  const { body } = JSON.parse(data);
  if (body !== undefined) document.querySelector("#messages").append(Object.assign(document.createElement("li"), { textContent: body }));
});
</script>`;
