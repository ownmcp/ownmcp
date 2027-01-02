export const formScript = `<script>
const { job, form, delay, steps, words, extra, changes, isSubmitNamedNext, isQuiet, isHeldOpen, isTurning, isMoving } = JSON.parse(document.querySelector("#applying").textContent);
const address = "/applying/jobs/" + job;
const counted = (name) => {
  const press = new XMLHttpRequest();
  press.open("POST", "/applying/pressed/" + name, false);
  press.send();
};
const post = (part, body = {}) => fetch(address + "/" + part + location.search, { method: "POST", body: JSON.stringify(body) });
const el = (name, attributes, ...children) => {
  const element = document.createElement(name);
  for (const [key, value] of Object.entries(attributes)) if (value !== undefined && value !== false) element.setAttribute(key, value === true ? "" : value);
  element.append(...children);
  return element;
};
const button = (name, text, press, more = {}) => {
  const made = el("button", { type: "button", ...more }, text);
  made.addEventListener("click", () => { counted(name); press(); });
  return made;
};
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const isShadow = form === "shadow";
const place = isShadow ? document.querySelector("#outlet").attachShadow({ mode: "open" }) : document.querySelector("#root");
let ids = 0;
let at = 0;
let box;
let asking;
const answers = new Map();

const answerOf = ({ label, value = "" }) => answers.get(label) ?? value;
const isOpen = (question) => {
  const answer = answerOf(question);
  if (question.kind === "suggestion") return answer !== "" && !question.options.includes(answer) || question.isRequired && answer === "";
  return question.isRequired && answer === "";
};

const marked = (role, name, isChecked, press) => {
  const around = el("div", { role, "aria-label": name, "aria-checked": String(isChecked) });
  const fill = () => {
    const id = "_r_" + (ids += 1) + "_";
    const input = el("input", { type: role, id, tabindex: "-1" });
    input.checked = around.getAttribute("aria-checked") === "true";
    around.replaceChildren(input, el("label", { for: id }), el("span", {}, name));
  };
  fill();
  around.addEventListener("click", (event) => { event.preventDefault(); press(around); fill(); });
  return Object.assign(around, { fill });
};

const choice = (question) => {
  const group = el("fieldset", { role: "radiogroup" });
  const options = question.options.map((option) => marked("radio", option, answerOf(question) === option, () => {
    answers.set(question.label, option);
    for (const other of options) { other.setAttribute("aria-checked", String(other.getAttribute("aria-label") === option)); other.fill(); }
  }));
  group.append(...options);
  return group;
};

const checkbox = (question) => marked("checkbox", question.label, answerOf(question) === "yes", (around) => {
  const isChecked = around.getAttribute("aria-checked") !== "true";
  around.setAttribute("aria-checked", String(isChecked));
  answers.set(question.label, isChecked ? "yes" : question.isRequired ? "" : "no");
});

const list = (question, attributes) => {
  const select = el("select", attributes, el("option", { value: "" }, "Select an option"), ...question.options.map((option) => el("option", { value: option }, option)));
  select.value = answerOf(question);
  select.addEventListener("change", () => answers.set(question.label, select.value));
  return select;
};

const typed = (question, attributes) => {
  const input = el("input", { type: question.kind === "file" ? "file" : question.kind === "number" ? "number" : "text", ...attributes });
  if (question.kind === "file") input.addEventListener("change", () => answers.set(question.label, input.files[0]?.name ?? ""));
  else { input.value = answerOf(question); input.addEventListener("input", () => answers.set(question.label, input.value)); }
  return input;
};

const suggested = (question, attributes) => {
  const around = el("div", {});
  const input = typed(question, { role: "combobox", "aria-autocomplete": "list", "aria-expanded": "false", ...attributes });
  let turn = 0;
  input.addEventListener("input", async () => {
    const mine = (turn += 1);
    await pause(Math.max(delay, 50));
    if (mine !== turn) return;
    around.querySelector("[role=listbox]")?.remove();
    const hits = input.value.trim() === "" ? [] : question.options.filter((option) => option.toLowerCase().includes(input.value.trim().toLowerCase().split(",")[0]));
    input.setAttribute("aria-expanded", String(hits.length > 0));
    if (hits.length === 0) return;
    around.append(el("div", { role: "listbox" }, ...hits.map((option) => {
      const line = el("div", { role: "option", "aria-selected": "false" }, el("span", {}, "\\n      " + option + "\\n    "));
      line.addEventListener("click", () => {
        counted("suggestion");
        input.value = option;
        answers.set(question.label, option);
        input.setAttribute("aria-expanded", "false");
        around.querySelector("[role=listbox]").remove();
      });
      return line;
    })));
  });
  around.append(input);
  return around;
};

const controls = { checkbox, choice, file: typed, list, number: typed, suggestion: suggested, text: typed };

const asked = (question) => {
  const id = "_r_" + (ids += 1) + "_";
  const isMarked = question.isRequired && !question.isUnmarked;
  const title = question.label + (isMarked ? "*" : "");
  const isGroup = question.kind === "choice" || question.kind === "checkbox";
  const control = controls[question.kind](question, { id, required: isMarked, "aria-label": question.named === "attribute" ? question.label : undefined });
  const name = question.named === "label" ? el("label", { for: id }, el("span", { "aria-hidden": "true" }, title), el("span", { class: "unseen" }, title)) : question.named === "paragraph" || isGroup ? el("p", {}, title) : undefined;
  return el("div", question.isOutside ? {} : { "data-question": question.id }, ...(name === undefined ? [] : [name]), control);
};

const close = () => { box?.remove(); box = undefined; asking?.remove(); asking = undefined; };

const ask = () => {
  if (box === undefined || asking !== undefined) return;
  const leave = (part) => async () => { await post(part); close(); };
  const content = [el("h2", {}, words.save), el("p", {}, words.saved), button("discard", words.discard, leave("discarded")), button("save", words.keep, leave("kept"))];
  asking = isShadow ? el("div", { role: "alertdialog" }, ...content) : el("dialog", { "data-testid": "dialog" }, el("div", { "data-testid": "dialog-content" }, ...content));
  place.append(asking);
  if (!isShadow) asking.showModal();
};

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || box === undefined) return;
  event.preventDefault();
  counted("escape");
  if (!isHeldOpen) ask();
}, { capture: true });

const submit = async () => {
  const shown = steps.flatMap(({ questions }) => questions);
  const answer = await post("applications", Object.fromEntries(shown.map((question) => [question.label, answerOf(question)])));
  if (!answer.ok) return void box?.querySelector("footer").before(el("p", { role: "alert" }, words.failed));
  close();
  if (!isQuiet) document.querySelector("#state").replaceChildren(el("span", {}, words.sent));
};

const turning = (next) => {
  if (!isTurning || at === steps.length - 1) return next;
  next.addEventListener("mousemove", () => {
    const turned = button("submit", words.submit, submit, { class: "submit" });
    next.replaceWith(turned);
  }, { once: true });
  return next;
};

let hasMoved = !isMoving;
const moving = (next) => {
  if (hasMoved || at === steps.length - 1) return next;
  next.addEventListener("mouseenter", () => {
    hasMoved = true;
    next.before(el("span", { style: "display: inline-block; width: 160px" }));
  }, { once: true });
  return next;
};

const go = () => {
  const step = steps[at];
  const open = step.questions.filter(isOpen);
  for (const old of box.querySelectorAll(".error")) old.remove();
  if (open.length > 0) return void box.querySelector("footer").before(...open.map(() => el("p", { class: "error" }, words.required)));
  if (changes === "next" && at === 0 && !step.questions.includes(extra)) {
    step.questions.push(extra);
    return show();
  }
  if (at === steps.length - 1) return void submit();
  at += 1;
  show();
};

const show = () => {
  const { title, questions } = steps[at];
  const isLast = at === steps.length - 1;
  const text = isLast ? words.submit : steps[at + 1].title === words.review ? words.check : words.next;
  box.replaceChildren(
    el("h2", { id: "dialog-header" }, words.apply),
    ...(isShadow ? [button("dismiss", "×", ask, { "aria-label": words.dismiss })] : []),
    el("p", {}, title),
    ...(steps.length > 1 ? [el("p", {}, at + 1 + "/" + steps.length)] : []),
    ...questions.map(asked),
    el("footer", {}, ...(at > 0 ? [button("back", words.back, () => { at -= 1; show(); })] : []), moving(turning(button(isLast ? "submit" : "next", text, go, { class: [isLast ? "submit" : "next", isLast && isSubmitNamedNext ? "next" : ""].join(" ").trim() })))),
  );
};

const open = async () => {
  if (box !== undefined) return;
  const { openings } = await (await post("openings")).json();
  await pause(delay);
  if (changes === "opening" && openings > 1 && !steps[0].questions.includes(extra)) steps[0].questions.push(extra);
  at = 0;
  box = isShadow ? el("div", { role: "dialog", "aria-labelledby": "dialog-header" }) : el("dialog", { "data-testid": "dialog", "aria-labelledby": "dialog-header" });
  place.append(box);
  show();
  if (!isShadow) box.showModal();
};

document.querySelector("#open")?.addEventListener("click", (event) => {
  counted("open");
  if (form === "away") return;
  event.preventDefault();
  void open();
});
</script>`;

export const trackerScript = `<script>
const { words, second, onMove, onMenu, isQuiet } = JSON.parse(document.querySelector("#tracker").textContent);
const counted = (name) => {
  const press = new XMLHttpRequest();
  press.open("POST", "/applying/pressed/" + name, false);
  press.send();
};
const moves = {
  title: (row) => { row.querySelector("h3 a").textContent = "Lamp Keeper"; },
  row: (row) => { row.parentElement.append(row); },
};
const entry = (name, text, press, look = "") => {
  const item = document.createElement("div");
  item.setAttribute("role", "menuitem");
  item.setAttribute("style", look);
  item.tabIndex = 0;
  item.textContent = text;
  item.addEventListener("click", () => { counted(name); press(); });
  return item;
};
const looks = { shown: "", hidden: "display: none", "without-size": "width: 0; height: 0; overflow: hidden" };
for (const row of document.querySelectorAll("main li")) if (onMove in moves) row.addEventListener("mousemove", () => moves[onMove](row), { once: true });
for (const button of document.querySelectorAll("[aria-haspopup=menu]")) button.addEventListener("click", () => {
  counted(button.dataset.name);
  document.querySelector("[role=menu]")?.remove();
  const row = button.closest("li");
  const menu = document.createElement("div");
  menu.setAttribute("role", "menu");
  if (second in looks) menu.append(entry("second-entry", words.archived, () => menu.remove(), looks[second]));
  for (const [name, text] of Object.entries(words)) menu.append(entry(name, text, async () => {
    menu.remove();
    const answer = await fetch("/applying/jobs/" + row.dataset.job + "/" + name + location.search, { method: "POST" });
    if (answer.ok && !isQuiet) row.remove();
  }));
  document.body.append(menu);
  if (onMenu in moves) moves[onMenu](row);
});
</script>`;
