import type { Dialog } from "@ownmcp.dev/format/change";
import type { Found, Root, Sight } from "./sight.ts";

interface Control extends Found {
  readonly localName: string;
  readonly type: string;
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
}

declare const document: Root;
declare const Event: new (type: string, options: { readonly bubbles: true; readonly composed: true }) => object;
declare const getComputedStyle: (element: Written, part?: "::before" | "::after") => { readonly display: string; readonly content: string };

export type FieldSeen = {
  readonly label: string;
  readonly kind: "text" | "number" | "list" | "choice" | "choices" | "suggestion" | "checkbox" | "unknown";
  readonly required: boolean;
  readonly value?: string;
  readonly options?: ReadonlyArray<string>;
};

export type FormSeen = {
  readonly fields: ReadonlyArray<FieldSeen>;
  readonly boxes: ReadonlyArray<boolean>;
  readonly unseen: ReadonlyArray<FieldSeen>;
  readonly ticksUnseen: boolean;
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
  const wordsIn = (node: Written, isWhole = false): string => {
    if (node.nodeType === 3) return node.data ?? "";
    if (node.nodeType !== 1 || (node as Written & Found).matches?.(`${isWhole ? "" : `[aria-hidden="true"], `}select, textarea`) === true) return "";
    const { display } = getComputedStyle(node);
    const words = display === "none" ? "" : [...node.childNodes].map((child) => wordsIn(child, isWhole)).join("");
    return display.startsWith("inline") ? words : ` ${words} `;
  };
  const textOf = (element: Found | undefined) => (element === undefined ? "" : collapsed(wordsIn(element as Found & Written)));
  const isStarred = (element: Found) =>
    wordsIn(element as Found & Written, true).includes("*") || [element, ...element.querySelectorAll("*")].some((part) => (["::before", "::after"] as const).some((side) => getComputedStyle(part as Found & Written, side).content.includes("*")));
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
    const pressedAt = (control: Control) => (isSeen(control) && wrapperOf(control) === undefined ? control : handlesOf(control).find(isSeen));
    const named = (element: Found | undefined) => {
      const ids = attribute(element, "aria-labelledby").split(" ").filter((id) => id !== "");
      return titled(ids.flatMap((id) => [...root.querySelectorAll(`[id="${id.replaceAll(/["\\]/gu, "\\$&")}"]`)].slice(0, 1)));
    };
    const said = (text: string): Title => ({ text, isStarred: text.includes("*") });
    const { uncheck } = dialog;
    const isBox = (control: Control) => uncheck !== undefined && control.type === "checkbox" && [...within(control), ...handlesOf(control)].some((part) => part.matches?.(uncheck.select));
    const isOff = (control: Control) => control.matches?.(":disabled") === true;
    const isFilled = (control: Control) => (ticked.has(control.type) ? control.checked === true : control.value.trim() !== "");
    const isShown = (control: Control) => control.type !== "file" && handlesOf(control).some(isSeen);
    const all = ([...form.querySelectorAll("input, select, textarea")] as unknown as ReadonlyArray<Control>).filter((control) => !buttons.has(control.type) && (!isOff(control) || (isShown(control) && isFilled(control))));
    const shownOnes = all.filter(isShown);
    const submits = seenIn(form, dialog.submit);
    const outerOnes = new Set(submits.flatMap((submit) => [...((submit as Control).form?.elements ?? [])]).filter((control) => !form.contains(control) && control.matches?.("input, select, textarea") === true && !buttons.has(control.type) && !isOff(control)));
    const unseenOnes = [...all.filter((control) => control.type !== "file" && !isShown(control)), ...outerOnes];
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
      return closest(control, `[role="combobox"], [aria-autocomplete="list"], [aria-autocomplete="both"]`) === undefined ? "text" : "suggestion";
    };
    const titleOf = (group: Group): Title => {
      const { members, place, question } = group;
      const [control] = members;
      if (control === undefined) return said("");
      const isMany = kindOf(group) === "choice" || kindOf(group) === "choices";
      const isAlone = groups.filter((one) => one.question === question).length === 1;
      const inQuestion = question === undefined || !isAlone ? [] : (dialog.label ?? []).flatMap((select) => [...question.querySelectorAll(select)]).filter((element) => !(isMany && members.some((member) => areaOf(group, member)?.contains(element) === true)) && !all.some((other) => !members.includes(other) && labelsOf(other).some((label) => label.contains(element))));
      const own = isMany ? [() => said(isShared(group) ? attribute(control, "aria-label") : "")] : [...labelsOf(control).map((label) => () => titled([label])), ...[control, wrapperOf(control)].flatMap((part) => [() => said(attribute(part, "aria-label")), () => named(part)])];
      const outer = [() => said(attribute(place, "aria-label")), () => named(place), () => titled([...(place?.querySelectorAll("legend") ?? [])].slice(0, 1))];
      return [...inQuestion.map((element) => () => titled([element])), ...own, ...outer].reduce((title, next) => (title.text === "" ? next() : title), said(""));
    };
    const isNeeded = ({ members, place }: Group) => [...members, ...members.map(wrapperOf), place].some((part) => attribute(part, "aria-required") === "true") || members.some(({ required }) => required);

    const optionsIn = (control: Control, isRequired: boolean) => [...(control.options ?? [])].filter((option) => !option.disabled && option.matches?.("[hidden]") !== true && (option.value !== "" || (!isRequired && collapsed(option.textContent) !== "")));
    const fieldOf = (group: Group): FieldSeen => {
      const title = titleOf(group);
      const kind = kindOf(group);
      const [control] = group.members;
      const seen = { label: title.text.replace(/\s*\*+$/u, ""), required: isNeeded(group) || title.isStarred };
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
      return { ...seen, kind, ...valued(control.value.trim()) };
    };

    const isOpenFile = (control: Control) => {
      if (control.type !== "file" || (control.files?.length ?? 0) > 0) return false;
      const question = questionOf(control);
      return question === undefined || !shownOnes.some((other) => question.contains(other));
    };
    const isUnanswerable = (question: Found) => isSeen(question) && !shownOnes.some((control) => question.contains(control)) && [...question.querySelectorAll(`input, select, textarea, button, [role="button"]`)].length > 0;
    const isForeign = (element: Found) => isSeen(element) && !all.some((control) => element.contains(control) || control.contains(element));
    const foreign = [
      ...all.filter(isOpenFile),
      ...unseenOnes.filter((control) => labelsOf(control).some(isSeen)),
      ...[...form.querySelectorAll(dialog.question)].filter(isUnanswerable),
      ...[...form.querySelectorAll(drawn)].filter(isForeign),
      ...rootsIn(form).slice(1).flatMap((inner) => [...inner.querySelectorAll(`input, select, textarea, ${drawn}`)].filter(isSeen)),
    ];
    return {
      fields: () => [...groups.map(fieldOf), ...foreign.map((): FieldSeen => ({ label: "", kind: "unknown", required: true }))],
      boxes: shownOnes.filter(isBox),
      unseen: () => grouped(unseenOnes).filter(({ members }) => members.some(isFilled)).map(fieldOf),
      ticksUnseen: unseenOnes.some((control) => isBox(control) && isFilled(control)),
      nexts: seenIn(form, dialog.next).filter((element) => !fits(element, dialog.submit)),
      submits,
      controlsOf: (label: string) => groups.filter((group) => fieldOf(group).label === label).flatMap(({ members }) => members),
      handles: (label: string, option: string | undefined) =>
        groups
          .filter((group) => fieldOf(group).label === label)
          .flatMap((group) => group.members.filter((member) => option === undefined || optionOf(group, member) === option))
          .flatMap((member) => pressedAt(member) ?? []),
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
      return form === undefined ? [] : form.boxes.filter(({ checked }) => checked).flatMap((control) => form.pressedAt(control) ?? []);
    },
    offers: () => {
      const form = only();
      return form === undefined ? [] : seenIn(form.root, { select: form.dialog.suggestion });
    },
    seen: (): FormSeen | undefined => {
      const form = only();
      return form === undefined ? undefined : { fields: form.fields(), boxes: form.boxes.map(({ checked }) => checked === true), unseen: form.unseen(), ticksUnseen: form.ticksUnseen, nexts: form.nexts.length, submits: form.submits.length, text: collapsed(form.form.innerText) };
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
