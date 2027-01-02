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
  readonly options?: Iterable<Found & { readonly value: string; readonly disabled: boolean }>;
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
declare const getComputedStyle: (element: Written) => { readonly display: string };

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
  readonly nexts: number;
  readonly submits: number;
  readonly text: string;
};

export type Act = { readonly label: string; readonly option?: string } | "leave";

export const forms = ({ around, collapsed, fits, isSeen, rootsIn, seenIn }: Sight, dialogs: ReadonlyArray<Dialog>) => {
  type Shown = { readonly index: number; readonly dialog: Dialog; readonly root: Root; readonly form: Found };
  type Group = { readonly type: string; readonly place: Found | undefined; readonly question: Found | undefined; readonly members: Array<Control> };

  const buttons = new Set(["hidden", "submit", "button", "reset", "image"]);
  const ticked = new Set(["radio", "checkbox"]);
  const written = new Set(["text", "email", "tel", "url", "search", "textarea"]);
  const drawn = `[contenteditable]:not([contenteditable="false"]), iframe, embed, object, [aria-haspopup="listbox"], ${["textbox", "combobox", "radio", "checkbox", "switch", "slider", "spinbutton"].map((role) => `[role="${role}"]`).join(", ")}`;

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
  const wordsIn = (node: Written): string => {
    if (node.nodeType === 3) return node.data ?? "";
    if (node.nodeType !== 1 || (node as Written & Found).matches?.(`[aria-hidden="true"], select, textarea`) === true) return "";
    const { display } = getComputedStyle(node);
    const words = display === "none" ? "" : [...node.childNodes].map(wordsIn).join("");
    return display.startsWith("inline") ? words : ` ${words} `;
  };
  const textOf = (element: Found | undefined) => (element === undefined ? "" : collapsed(wordsIn(element as Found & Written)));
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
    const named = (element: Found | undefined) => {
      const ids = attribute(element, "aria-labelledby").split(" ").filter((id) => id !== "");
      return collapsed(ids.map((id) => textOf([...root.querySelectorAll(`[id="${id.replaceAll(/["\\]/gu, "\\$&")}"]`)][0])).join(" "));
    };
    const { uncheck } = dialog;
    const isBox = (control: Control) => uncheck !== undefined && control.type === "checkbox" && [...within(control), ...handlesOf(control)].some((part) => part.matches?.(uncheck.select));
    const all = ([...form.querySelectorAll("input, select, textarea")] as unknown as ReadonlyArray<Control>).filter((control) => !buttons.has(control.type) && control.matches?.(":disabled") !== true);
    const shownOnes = all.filter((control) => control.type !== "file" && handlesOf(control).some(isSeen));
    const questionOf = (control: Control) => closest(control, dialog.question);

    const groups: Array<Group> = [];
    for (const control of shownOnes.filter((one) => !isBox(one))) {
      const { type, name } = control;
      const question = questionOf(control);
      const set = closest(control, `fieldset, [role="radiogroup"], [role="group"]`);
      const place = type === "radio" ? (set ?? question) : type === "checkbox" ? (question ?? set) : undefined;
      const group = ticked.has(type) ? groups.find((one) => one.type === type && one.place === place && (place !== undefined || (type === "radio" && name !== "" && one.members[0]?.name === name))) : undefined;
      if (group === undefined) groups.push({ type, place, question, members: [control] });
      else group.members.push(control);
    }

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
    const titleOf = (group: Group) => {
      const { members, place, question } = group;
      const [control] = members;
      if (control === undefined) return "";
      const isMany = kindOf(group) === "choice" || kindOf(group) === "choices";
      const isAlone = groups.filter((one) => one.question === question).length === 1;
      const inQuestion = question === undefined || !isAlone ? [] : (dialog.label ?? []).flatMap((select) => [...question.querySelectorAll(select)]).filter((element) => !(isMany && members.some((member) => areaOf(group, member)?.contains(element) === true)) && !all.some((other) => !members.includes(other) && labelsOf(other).some((label) => label.contains(element))));
      const own = isMany ? [() => (isShared(group) ? attribute(control, "aria-label") : "")] : [...labelsOf(control).map((label) => () => textOf(label)), ...[control, wrapperOf(control)].flatMap((part) => [() => attribute(part, "aria-label"), () => named(part)])];
      const outer = [() => attribute(place, "aria-label"), () => named(place), () => textOf([...(place?.querySelectorAll("legend") ?? [])][0])];
      return [...inQuestion.map((element) => () => textOf(element)), ...own, ...outer].reduce((text, next) => (text === "" ? next() : text), "");
    };
    const isStarred = (title: string) => /\*$/u.test(title);
    const isNeeded = ({ members, place }: Group) => [...members, ...members.map(wrapperOf), place].some((part) => attribute(part, "aria-required") === "true") || members.some(({ required }) => required);

    const fieldOf = (group: Group): FieldSeen => {
      const title = titleOf(group);
      const kind = kindOf(group);
      const [control] = group.members;
      const seen = { label: title.replace(/\s*\*+$/u, ""), required: isNeeded(group) || isStarred(title) };
      const valued = (value: string) => (value === "" ? {} : { value });
      if (control === undefined || kind === "unknown") return { ...seen, kind: "unknown" };
      if (kind === "list") {
        const options = [...(control.options ?? [])].filter(({ value, disabled }) => value !== "" && !disabled);
        return { ...seen, kind, ...valued(collapsed([...(control.options ?? [])].find(({ value }) => value !== "" && value === control.value)?.textContent)), options: options.map(({ textContent }) => collapsed(textContent)) };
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
      if (question !== undefined && shownOnes.some((other) => question.contains(other))) return false;
      return control.required || [control, ...labelsOf(control)].some(isSeen);
    };
    const isForeign = (element: Found) => isSeen(element) && !all.some((control) => element.contains(control) || control.contains(element));
    const foreign = [
      ...all.filter(isOpenFile),
      ...[...form.querySelectorAll(drawn)].filter(isForeign),
      ...rootsIn(form).slice(1).flatMap((inner) => [...inner.querySelectorAll(`input, select, textarea, ${drawn}`)].filter(isSeen)),
    ];
    return {
      fields: () => [...groups.map(fieldOf), ...foreign.map((): FieldSeen => ({ label: "", kind: "unknown", required: true }))],
      boxes: shownOnes.filter(isBox),
      nexts: seenIn(form, dialog.next).filter((element) => !fits(element, dialog.submit)),
      submits: seenIn(form, dialog.submit),
      controlsOf: (label: string) => groups.filter((group) => fieldOf(group).label === label).flatMap(({ members }) => members),
      handles: (label: string, option: string | undefined) =>
        groups
          .filter((group) => fieldOf(group).label === label)
          .flatMap((group) => group.members.filter((member) => option === undefined || optionOf(group, member) === option))
          .flatMap((member) => handlesOf(member).find(isSeen) ?? []),
      handleOf: (control: Control) => handlesOf(control).find(isSeen),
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
      return form === undefined ? [] : form.boxes.filter(({ checked }) => checked).flatMap((control) => form.handleOf(control) ?? []);
    },
    offers: () => {
      const form = only();
      return form === undefined ? [] : seenIn(form.root, { select: form.dialog.suggestion });
    },
    seen: (): FormSeen | undefined => {
      const form = only();
      return form === undefined ? undefined : { fields: form.fields(), boxes: form.boxes.map(({ checked }) => checked === true), nexts: form.nexts.length, submits: form.submits.length, text: collapsed(form.form.innerText) };
    },
    act: (act: Act) => {
      const form = only();
      if (form === undefined) return false;
      if (act === "leave") {
        (form.root.activeElement as Control | null)?.blur();
        return true;
      }
      const [control, ...more] = form.controlsOf(act.label);
      if (control === undefined || more.length > 0) return false;
      if (act.option === undefined) {
        if (form.root.activeElement !== control) return false;
        control.select();
        return true;
      }
      const [option, ...others] = [...(control.options ?? [])].filter(({ value, disabled, textContent }) => value !== "" && !disabled && collapsed(textContent) === act.option);
      if (option === undefined || others.length > 0) return false;
      control.value = option.value;
      for (const type of ["input", "change"]) control.dispatchEvent(new Event(type, { bubbles: true, composed: true }));
      return true;
    },
  };
};

export type Forms = ReturnType<typeof forms>;
