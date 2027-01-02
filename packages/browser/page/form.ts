import type { Dialog } from "@ownmcp.dev/format/change";
import type { Found, Root, Sight } from "./sight.ts";

interface Control extends Found {
  readonly localName: string;
  readonly type: string;
  readonly id: string;
  readonly name: string;
  readonly checked?: boolean;
  readonly required: boolean;
  readonly multiple?: boolean;
  readonly labels: Iterable<Found> | null;
  readonly files: { readonly length: number } | null;
  readonly form?: { readonly elements: Iterable<Control> } | null;
  readonly options?: Iterable<Found & { readonly value: string; readonly disabled: boolean; readonly selected: boolean }>;
  readonly select: () => void;
  readonly blur: () => void;
  readonly dispatchEvent: (event: object) => boolean;
  value: string;
}

interface Written {
  readonly nodeType: number;
  readonly data?: string;
  readonly childNodes: Iterable<Written>;
  readonly shadowRoot?: Written | null;
  readonly assignedNodes?: () => ReadonlyArray<Written>;
}

type Style = { readonly display: string; readonly visibility: string; readonly opacity: string; readonly content: string };

declare const document: Root;
declare const globalThis: { ownmcpFields?: { readonly numbers: WeakMap<object, number>; last: number } };
declare const Event: new (type: string, options: { readonly bubbles: true; readonly composed: true }) => object;
declare const getComputedStyle: (element: object, part?: "::before" | "::after") => Style;

export type FieldSeen = {
  readonly label: string;
  readonly kind: "text" | "number" | "list" | "choice" | "choices" | "suggestion" | "checkbox" | "unknown";
  readonly required: boolean;
  readonly value?: string;
  readonly options?: ReadonlyArray<string>;
};

export type CodeSeen = {
  readonly element: number;
  readonly key: string;
  readonly name: string;
  readonly label: string;
  readonly labels: ReadonlyArray<string>;
  readonly value: string;
  readonly shown: string;
};

export type FormSeen = {
  readonly fields: ReadonlyArray<FieldSeen>;
  readonly boxes: ReadonlyArray<boolean>;
  readonly unseen: ReadonlyArray<FieldSeen>;
  readonly ticksUnseen: boolean;
  readonly codes: ReadonlyArray<CodeSeen>;
  readonly nexts: number;
  readonly submits: number;
  readonly text: string;
};

export type Act = { readonly label: string; readonly option?: string } | "leave";

export const forms = ({ around, collapsed, fits, isSeen, rootsIn, seenIn }: Sight, dialogs: ReadonlyArray<Dialog>) => {
  type Shown = { readonly index: number; readonly dialog: Dialog; readonly root: Root; readonly form: Found };
  type Title = { readonly text: string; readonly isStarred: boolean };
  type Group = { readonly type: string; readonly place: Found | undefined; readonly question: Found | undefined; readonly members: Array<Control> };

  const buttons = new Set(["hidden", "submit", "button", "reset", "image"]);
  const fields = "input, select, textarea";
  const ticked = new Set(["radio", "checkbox"]);
  const written = new Set(["text", "email", "tel", "url", "search", "textarea"]);
  const drawn = `[contenteditable]:not([contenteditable="false"]), iframe, embed, object, [aria-haspopup="listbox"], [aria-pressed], [aria-checked], ${["textbox", "combobox", "radio", "checkbox", "switch", "slider", "spinbutton"].map((role) => `[role="${role}"]`).join(", ")}`;

  const rootOf = (dialog: Dialog | undefined) => {
    if (dialog?.shadow === undefined) return dialog === undefined ? undefined : document;
    const [root, ...more] = [...document.querySelectorAll(dialog.shadow)].flatMap(({ shadowRoot }) => shadowRoot ?? []);
    return more.length > 0 ? undefined : root;
  };
  const shown = (): ReadonlyArray<Shown> =>
    dialogs.flatMap((dialog, index) => {
      const root = rootOf(dialog);
      return root === undefined ? [] : seenIn(root, { select: dialog.form }).map((form) => ({ index, dialog, root, form }));
    });
  const wordsIn = (node: Written, passes: (element: Found) => boolean): string => {
    if (node.nodeType === 3) return node.data ?? "";
    if (node.nodeType !== 1 || passes(node as Written & Found)) return "";
    const { display } = getComputedStyle(node);
    const words = display === "none" ? "" : [...node.childNodes].map((child) => wordsIn(child, passes)).join("");
    return display.startsWith("inline") ? words : ` ${words} `;
  };
  const textOf = (element: Found | undefined) => (element === undefined ? "" : collapsed(wordsIn(element as Found & Written, (part) => part.matches?.(`[aria-hidden="true"], select, textarea`) === true)));
  const isHidden = ({ display, visibility, opacity }: Style) => display === "none" || visibility !== "visible" || opacity === "0";
  const hasStar = (text: string) => text.replaceAll(/\(\s*(\**)\s*\)|\([^()]*\)/gu, "$1").search(/(?<!\p{L})\*|\*(?!\p{Ll})/u) !== -1;
  const drawsStar = (element: Found): boolean =>
    !isHidden(getComputedStyle(element)) &&
    ((["::before", "::after"] as const).map((side) => getComputedStyle(element, side)).some((style) => !isHidden(style) && hasStar(style.content)) ||
      [...element.querySelectorAll(":scope > *")].some(drawsStar));
  const isStarred = (element: Found) => hasStar(wordsIn(element as Found & Written, (part) => part.matches?.("select, textarea") === true || isHidden(getComputedStyle(part)))) || drawsStar(element);
  const shownIn = (node: Written, isPassing = false): string => {
    const element = node as Written & Found;
    if (element.matches?.("select, textarea") === true) return "";
    const isQuiet = element.matches?.(`[role="alert"], [aria-live="assertive"]`) !== true && (isPassing || element.matches?.(`[role="status"], [role="timer"], [aria-live="polite"], time, output`) === true);
    const { display, visibility } = getComputedStyle(node);
    if (display === "none") return "";
    const assigned = node.assignedNodes?.() ?? [];
    const children = assigned.length > 0 ? assigned : (node.shadowRoot ?? node).childNodes;
    const words = [...children].map((child) => (child.nodeType === 1 ? shownIn(child, isQuiet) : child.nodeType === 3 && !isQuiet && visibility === "visible" ? (child.data ?? "") : "")).join("");
    return display.startsWith("inline") ? words : ` ${words} `;
  };
  const parentOf = (element: Found) => around(element).slice(1).find(({ matches }) => matches !== undefined);
  const isContents = (element: Found) => getComputedStyle(element).display === "contents";
  const isRendered = (element: Found | undefined): boolean => element !== undefined && (element.checkVisibility({ visibilityProperty: true, opacityProperty: true }) || (isContents(element) && isRendered(parentOf(element))));
  const holdsSeen = (element: Found) => [element, ...[element.shadowRoot].flatMap((root) => root ?? [])].some((root) => [...root.querySelectorAll("*")].some(isSeen));
  const isPresent = (element: Found | undefined): boolean => element !== undefined && (isSeen(element) || (isContents(element) && isPresent(parentOf(element))) || (isRendered(element) && ((element.shadowRoot === null && (element as Control).localName.includes("-")) || holdsSeen(element))));
  const titled = (elements: ReadonlyArray<Found>): Title => ({ text: collapsed(elements.map(textOf).join(" ")), isStarred: elements.some(isStarred) });
  const attribute = (element: Found | undefined, name: string) => collapsed(element?.getAttribute(name));

  const partsOf = ({ dialog, root, form }: Shown) => {
    const within = (element: Found) => {
      const path = around(element);
      return path.slice(0, path.indexOf(form));
    };
    const closest = (element: Found, select: string) => within(element).find((part) => part.matches?.(select));
    const wrapperOf = (control: Control) => (ticked.has(control.type) ? closest(control, `[role="${control.type}"]`) : undefined);
    const labelsOf = (control: Control) => [...(control.labels ?? [])];
    const handlesOf = (control: Control) => (ticked.has(control.type) ? [...[wrapperOf(control)].flatMap((wrapper) => wrapper ?? []), ...labelsOf(control), control] : [control]);
    const isList = (control: Control) => closest(control, `[role="combobox"], [aria-autocomplete="list"], [aria-autocomplete="both"]`) !== undefined;
    const isFaded = (control: Found) => (control as Control).localName === "input" && isList(control as Control) && getComputedStyle(control).opacity === "0" && control.checkVisibility() && getComputedStyle(control).visibility === "visible" && isPresent(parentOf(control));
    const pressedAt = (control: Control) => [...new Set(wrapperOf(control) === undefined ? [control, ...handlesOf(control)] : handlesOf(control))].filter((handle) => isSeen(handle) || isFaded(handle));
    const pointed = (element: Found | undefined, name: string) =>
      attribute(element, name).split(" ").filter((id) => id !== "").flatMap((id) => [...root.querySelectorAll(`[id="${id.replaceAll(/["\\]/gu, "\\$&")}"]`)].slice(0, 1));
    const named = (element: Found | undefined) => titled(pointed(element, "aria-labelledby"));
    const said = (text: string): Title => ({ text, isStarred: hasStar(text) });
    const { uncheck } = dialog;
    const isBox = (control: Control) => uncheck !== undefined && control.type === "checkbox" && [...within(control), ...handlesOf(control)].some((part) => part.matches?.(uncheck.select));
    const isOff = (control: Control) => control.matches?.(":disabled") === true;
    const isFilled = (control: Control) => (ticked.has(control.type) ? control.checked === true : control.value.trim() !== "");
    const isShown = (control: Control) => control.type !== "file" && (handlesOf(control).some(isSeen) || isFaded(control));
    const all = ([...form.querySelectorAll(fields)] as unknown as ReadonlyArray<Control>).filter((control) => !buttons.has(control.type) && (!isOff(control) || (isShown(control) && isFilled(control))));
    const shownOnes = all.filter(isShown);
    const submits = seenIn(form, dialog.submit);
    const outerOnes = [...new Set(submits.flatMap((submit) => [...((submit as Control).form?.elements ?? [])]).filter((control) => !form.contains(control) && control.matches?.(fields) === true && !isOff(control)))];
    const unseenOnes = [...all.filter((control) => control.type !== "file" && !isShown(control)), ...outerOnes.filter(({ type }) => !buttons.has(type))];
    const questionOf = (control: Control) => closest(control, dialog.question);

    const grouped = (controls: ReadonlyArray<Control>) => {
      const groups: Array<Group> = [];
      for (const control of controls.filter((one) => !isBox(one))) {
        const { type, name } = control;
        const question = questionOf(control);
        const set = closest(control, `fieldset, [role="radiogroup"], [role="group"]`);
        const place = type === "radio" ? (set ?? question) : type === "checkbox" ? (question ?? set) : undefined;
        const group = ticked.has(type) ? groups.find((one) => one.type === type && one.place === place && (type === "radio" ? one.members[0]?.name === name && (place !== undefined || name !== "") : place !== undefined)) : undefined;
        if (group === undefined) groups.push({ type, place, question, members: [control] });
        else group.members.push(control);
      }
      return groups;
    };
    const groups = grouped(shownOnes);
    const unseenGroups = grouped(unseenOnes);

    const areaOf = ({ members }: Group, member: Control) => (members.length === 1 ? handlesOf(member)[0] : within(member).filter((part) => members.every((other) => other === member || !part.contains(other))).at(-1));
    const isShared = ({ members }: Group) => members.length > 1 && new Set(members.map((member) => attribute(member, "aria-label"))).size === 1;
    const optionOf = (group: Group, member: Control) =>
      [() => attribute(wrapperOf(member), "aria-label"), ...labelsOf(member).map((label) => () => textOf(label)), () => (isShared(group) ? "" : attribute(member, "aria-label")), () => textOf(areaOf(group, member))].reduce((text, next) => (text === "" ? next() : text), "");
    const kindOf = ({ members: [control, ...more] }: Group): FieldSeen["kind"] => {
      if (control === undefined) return "unknown";
      if (control.localName === "select") return control.multiple === true ? "unknown" : "list";
      if (control.type === "radio") return "choice";
      if (control.type === "checkbox") return more.length > 0 ? "choices" : "checkbox";
      if (control.type === "number") return "number";
      if (!written.has(control.type)) return "unknown";
      return isList(control) ? "suggestion" : "text";
    };
    const isShownBy = (question: Found, { members }: Group) =>
      members.some((member) =>
        handlesOf(member).some((handle) => {
          const path = around(handle);
          const inner = path.slice(0, path.indexOf(question)).filter(({ matches }) => matches !== undefined).map((part) => getComputedStyle(part));
          return question.contains(handle) && !inner.some(({ display, opacity }) => display === "none" || opacity === "0") && (inner[0]?.visibility ?? "visible") === getComputedStyle(question).visibility;
        }),
      );
    const titleOf = (group: Group): Title => {
      const { members, place, question } = group;
      const [control] = members;
      if (control === undefined) return said("");
      const isMany = kindOf(group) === "choice" || kindOf(group) === "choices";
      const isAlone = question !== undefined && !(groups.includes(group) ? groups : [...groups, ...unseenGroups]).some((one) => one !== group && one.question === question && (groups.includes(one) || isShownBy(question, one)));
      const inQuestion = !isAlone ? [] : (dialog.label ?? []).flatMap((select) => [...question.querySelectorAll(select)]).filter((element) => !(isMany && members.some((member) => areaOf(group, member)?.contains(element) === true)) && !all.some((other) => !members.includes(other) && labelsOf(other).some((label) => label.contains(element))));
      const own = isMany ? [() => said(isShared(group) ? attribute(control, "aria-label") : "")] : [...labelsOf(control).map((label) => () => titled([label])), ...[control, wrapperOf(control)].flatMap((part) => [() => said(attribute(part, "aria-label")), () => named(part)])];
      const outer = [() => said(attribute(place, "aria-label")), () => named(place), () => titled([...(place?.querySelectorAll("legend") ?? [])].slice(0, 1))];
      return [...inQuestion.map((element) => () => titled([element])), ...own, ...outer].reduce((title, next) => (title.text === "" ? next() : title), said(""));
    };
    const isNeeded = ({ members, place }: Group) => [...members, ...members.map(wrapperOf), place].some((part) => attribute(part, "aria-required") === "true") || members.some(({ required }) => required);

    const optionsIn = (control: Control, isRequired: boolean) => [...(control.options ?? [])].filter((option) => !option.disabled && option.matches?.("[hidden]") !== true && (option.value !== "" || (!isRequired && collapsed(option.textContent) !== "")));
    const textBeside = (control: Control) => {
      const question = questionOf(control);
      const titles = [...labelsOf(control), ...pointed(control, "aria-labelledby"), ...(dialog.label ?? []).flatMap((select) => [...(question?.querySelectorAll(select) ?? [])])];
      const lists = [control, closest(control, `[role="combobox"]`)].flatMap((part) => ["aria-controls", "aria-owns", "aria-describedby"].flatMap((name) => pointed(part, name)));
      const path = within(control).slice(1).filter(({ matches }) => matches !== undefined);
      const end = path.findIndex((part) => part === question || [...titles, ...submits, ...all.filter((one) => one !== control)].some((one) => part.contains(one)));
      const part = path.slice(0, end === -1 ? undefined : end).at(-1);
      const isPassed = (one: Found) => one.matches?.(`[aria-hidden="true"], [role="listbox"], [role="status"], [aria-live], button, [role="button"], select, textarea`) === true || lists.includes(one);
      const text = part === undefined ? "" : collapsed(wordsIn(part as Found & Written, isPassed));
      return /[\p{L}\p{N}]/u.test(text) ? text : "";
    };
    const labelOf = ({ text }: Title) => text.replace(/\s*\*+$/u, "");
    const fieldOf = (group: Group): FieldSeen => {
      const title = titleOf(group);
      const kind = kindOf(group);
      const [control] = group.members;
      const seen = { label: labelOf(title), required: isNeeded(group) || title.isStarred };
      const valued = (value: string) => (value === "" ? {} : { value });
      if (control === undefined || kind === "unknown") return { ...seen, kind: "unknown" };
      if (kind === "list") {
        const options = optionsIn(control, seen.required);
        const chosen = [...(control.options ?? [])].find((option) => option.selected && (option.value !== "" || options.includes(option)));
        return { ...seen, kind, ...valued(collapsed(chosen?.textContent)), options: options.map(({ textContent }) => collapsed(textContent)) };
      }
      if (kind === "checkbox") return { ...seen, kind, ...valued(control.checked === true ? "yes" : "") };
      if (kind === "choice" || kind === "choices") {
        const ticks = group.members.filter(({ checked }) => checked).map((member) => optionOf(group, member));
        return { ...seen, kind: kind === "choice" && ticks.length > 1 ? "unknown" : kind, ...valued(ticks.join("\n")), options: group.members.map((member) => optionOf(group, member)) };
      }
      return { ...seen, kind, ...valued(control.value.trim() === "" && kind === "suggestion" ? textBeside(control) : control.value.trim()) };
    };

    const holdsField = (part: Found | undefined) => part !== undefined && shownOnes.some((control) => part.contains(control));
    const isButton = (element: Found | null) => element !== null && element.matches?.(`button, a[href], [role="button"]`) === true && isSeen(element) && ![dialog.submit, dialog.next].some((known) => fits(element, known));
    const isSpokenOf = (control: Control) => {
      if ([...labelsOf(control), ...pointed(control, "aria-labelledby"), ...pointed(control, "aria-describedby")].some(isSeen) || [control.previousElementSibling, control.nextElementSibling].some(isButton)) return true;
      const place = within(control).slice(1).find((part) => textOf(part) !== "");
      return place !== undefined && !holdsField(place);
    };
    const isOpenFile = (control: Control) => {
      if (control.type !== "file" || (control.files?.length ?? 0) > 0) return false;
      if (!isSeen(control) && (control.required || attribute(control, "aria-required") === "true")) return true;
      return !holdsField(questionOf(control)) && (isSeen(control) || isSpokenOf(control));
    };
    const isCode = (element: Found) => (element as Control).localName === "input" && (element as Control).type === "hidden";
    const isUnanswerable = (question: Found) => {
      if (!isSeen(question) || holdsField(question)) return false;
      const parts = [...question.querySelectorAll(`${fields}, button, [role="button"]`)];
      return parts.some((part) => !isCode(part)) || (parts.length > 0 && textOf(question) !== "" && !parts.some((part) => isFilled(part as Control)));
    };
    const isForeign = (element: Found) => isSeen(element) && !all.some((control) => element.contains(control) || control.contains(element));
    const chosenLists = (root: Pick<Root, "querySelectorAll">) => [...root.querySelectorAll(`[role="listbox"]`)].filter((list) => [...list.querySelectorAll(`[role="option"][aria-selected="true"], [role="option"][aria-checked="true"]`)].length > 0);
    const offered = all.flatMap((control) => [control, closest(control, `[role="combobox"]`)].flatMap((part) => ["aria-controls", "aria-owns"].flatMap((name) => pointed(part, name))));
    const owners = new Set([around(form).find((part) => part.matches?.("form")), ...form.querySelectorAll("form"), ...[...all, ...submits].map((control) => (control as Control).form)].flatMap((owner) => owner ?? []));
    const isOwnButton = (element: Control) => {
      if (element.matches?.(`[role="button"], [type="submit"], [type="button"], [type="reset"]`) === true || [dialog.submit, dialog.next].some((known) => fits(element, known))) return true;
      if (element.shadowRoot === null || attribute(element, "name") !== "" || !/(?<!check|radio|switch|toggle)-button$/u.test(element.localName)) return false;
      const inner = [...element.shadowRoot.querySelectorAll(`button, a[href], ${fields}, ${drawn}`)];
      return inner.length <= 1 && inner.every((part) => part.matches?.(`button:not(${drawn}), a[href]:not(${drawn})`) === true);
    };
    const isOwnField = (element: Control) => element.localName.includes("-") && !isOwnButton(element) && isPresent(element) && (attribute(element, "name") !== "" || !all.some((control) => element.contains(control)));
    const isInnerField = (control: Control, host: Found | undefined) => !buttons.has(control.type) && isPresent(host) && (isFilled(control) || control.checkVisibility());
    const numberOf = (control: Control) => {
      const known = (globalThis.ownmcpFields ??= { numbers: new WeakMap(), last: 0 });
      const number = known.numbers.get(control) ?? (known.last += 1);
      known.numbers.set(control, number);
      return number;
    };
    const codes = () => {
      const hidden = [...([...form.querySelectorAll(fields)] as unknown as ReadonlyArray<Control>).filter((control) => !isOff(control)), ...outerOnes].filter((control) => isCode(control) && questionOf(control) !== undefined);
      const nameOf = ({ name, id }: Control) => [name, id, "hidden"].find((text) => text !== "") ?? "";
      return hidden.flatMap((control, index) => {
        const question = questionOf(control);
        const value = control.value.trim();
        if (/^(?:0|no|off|false)$/iu.test(value) && all.some((one) => one.type === "checkbox" && one.name !== "" && one.name === control.name && questionOf(one) === question)) return [];
        const name = nameOf(control);
        const before = hidden.slice(0, index).filter((one) => nameOf(one) === name);
        const inQuestion = before.filter((one) => questionOf(one) === question).length;
        const labels = groups.filter((group) => group.question === question).map((group) => fieldOf(group).label);
        const unseen = unseenGroups.find((group) => question !== undefined && group.question === question && isShownBy(question, group));
        const title = labels[0] ?? labelOf(titleOf(unseen ?? { type: control.type, place: question, question, members: [control] }));
        return { element: numberOf(control), key: `${name} ${before.length}`, name, label: `${title === "" ? "" : `${title}: `}${name}${inQuestion === 0 ? "" : ` ${inQuestion + 1}`}`, labels, value, shown: value };
      });
    };
    const ticks = ([...form.querySelectorAll(`input[type="checkbox"]`)] as unknown as ReadonlyArray<Control>).filter(isBox).flatMap((control) => [...within(control), ...handlesOf(control)]);
    const strays = uncheck === undefined ? [] : [...form.querySelectorAll(uncheck.select)].filter((element) => !ticks.includes(element));
    const foreign = [
      ...all.filter(isOpenFile),
      ...unseenOnes.filter((control) => labelsOf(control).some(isSeen)),
      ...[...form.querySelectorAll(dialog.question)].filter(isUnanswerable),
      ...[...form.querySelectorAll(drawn), ...chosenLists(form).filter((list) => !offered.includes(list) || attribute(list, "aria-multiselectable") === "true")].filter(isForeign),
      ...[...owners].flatMap((owner) => [...((owner as Control["form"] & object).elements ?? [])].filter(isOwnField)),
      ...strays.filter(isPresent),
      ...rootsIn(form).slice(1).flatMap((inner) => [
        ...([...inner.querySelectorAll(fields)] as unknown as ReadonlyArray<Control>).filter((control) => isInnerField(control, (inner as Root).host)),
        ...[...inner.querySelectorAll(drawn), ...chosenLists(inner)].filter(isSeen),
      ]),
    ];
    return {
      fields: () => [...groups.map(fieldOf), ...foreign.map((): FieldSeen => ({ label: "", kind: "unknown", required: true }))],
      boxes: shownOnes.filter(isBox),
      unseen: () => unseenGroups.filter(({ members }) => members.some(isFilled)).map(fieldOf),
      ticksUnseen: unseenOnes.some((control) => isBox(control) && isFilled(control)) || strays.some((element) => !isPresent(element)),
      codes,
      nexts: seenIn(form, dialog.next).filter((element) => !fits(element, dialog.submit)),
      submits,
      controlsOf: (label: string) => groups.filter((group) => fieldOf(group).label === label).flatMap(({ members }) => members),
      handles: (label: string, option: string | undefined) =>
        groups
          .filter((group) => fieldOf(group).label === label)
          .flatMap((group) => group.members.filter((member) => option === undefined || optionOf(group, member) === option))
          .map(pressedAt)
          .filter((handles) => handles.length > 0),
      pressedAt,
      optionsOf: (control: Control, label: string) => optionsIn(control, groups.some((group) => fieldOf(group).label === label && fieldOf(group).required)),
    };
  };

  const only = () => {
    const [first, ...more] = shown();
    return first === undefined || more.length > 0 ? undefined : { ...first, ...partsOf(first) };
  };

  return {
    shown,
    rootOf,
    nexts: () => only()?.nexts ?? [],
    submits: () => only()?.submits ?? [],
    handles: (label: string, option?: string) => only()?.handles(label, option) ?? [],
    ticks: () => {
      const form = only();
      return form === undefined ? [] : form.boxes.filter(({ checked }) => checked).map(form.pressedAt).filter((handles) => handles.length > 0);
    },
    offers: () => {
      const form = only();
      return form === undefined ? [] : seenIn(form.root, { select: form.dialog.suggestion });
    },
    seen: (): FormSeen | undefined => {
      const form = only();
      return form === undefined ? undefined : { fields: form.fields(), boxes: form.boxes.map(({ checked }) => checked === true), unseen: form.unseen(), ticksUnseen: form.ticksUnseen, codes: form.codes(), nexts: form.nexts.length, submits: form.submits.length, text: collapsed(shownIn(form.form as Found & Written)) };
    },
    act: (act: Act) => {
      const form = only();
      if (form === undefined) return false;
      if (act === "leave") {
        (form.root.activeElement as Control | null)?.blur();
        return true;
      }
      const [control, ...more] = form.controlsOf(act.label);
      if (control === undefined || more.length > 0 || control.matches?.(":disabled") === true) return false;
      if (act.option === undefined) {
        if (form.root.activeElement !== control) return false;
        control.select();
        return true;
      }
      const [option, ...others] = form.optionsOf(control, act.label).filter(({ textContent }) => collapsed(textContent) === act.option);
      if (option === undefined || others.length > 0) return false;
      control.value = option.value;
      for (const type of ["input", "change"]) control.dispatchEvent(new Event(type, { bubbles: true, composed: true }));
      return true;
    },
  };
};

export type Forms = ReturnType<typeof forms>;
