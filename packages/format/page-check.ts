import { fieldOf, inputIssuesOf, normalizeOrigin, originReason, type Path, pathIssueOf, placeholders, queryTemplates } from "./address-check.ts";
import { type Dialog, type Element, otherFields, type Press, type PressTask, type WriteTask } from "./change.ts";
import { cssIssueOf } from "./css.ts";
import type { CompiledOperation, CompiledPage, CompiledPress, RecipeDocument, Task } from "./document.ts";
import type { Page, PageOperation, PageTask, SectionsTask } from "./page.ts";
import type { AuthorSchema, Role } from "./profile.ts";
import type { Json } from "./source.ts";
import { declaredOf, isObject, type QueryEntry, requiredOf } from "./values.ts";

type Refuse = (path: Path, reason: string) => void;

interface Context {
  readonly refuse: Refuse;
  readonly authorSchema: (path: Path, role: Role, schema: Json) => AuthorSchema | undefined;
}

interface TaskContext {
  readonly refuse: Refuse;
  readonly operations: ReadonlyMap<string, CompiledOperation>;
  readonly changes: (task: Task) => boolean;
}

const own = <V>(record: { readonly [name: string]: V } | undefined, name: string): V | undefined => (record !== undefined && Object.hasOwn(record, name) ? record[name] : undefined);

export const chargeIssuesOf = ({ limits }: Pick<RecipeDocument, "limits">, charge: Pick<PageOperation, "class" | "furtherClasses" | "weight" | "route">) => {
  const classIssues = (name: string, at: Path) => {
    const limit = own(limits.classes, name);
    if (limit === undefined) return [{ at, reason: `limits declares no action class ${name}` }];
    return charge.weight > limit.maximum ? [{ at: ["weight"], reason: `the weight exceeds the maximum ${limit.maximum} of the class ${name}` }] : [];
  };
  const named = [charge.class, ...(charge.furtherClasses ?? [])];
  return [
    ...classIssues(charge.class, ["class"]),
    ...(charge.furtherClasses ?? []).flatMap((name, index) => (named.indexOf(name) <= index ? [{ at: ["furtherClasses", index], reason: `the class ${name} is named twice` }] : classIssues(name, ["furtherClasses", index]))),
    ...(Object.hasOwn(limits.routes, charge.route) ? [] : [{ at: ["route"], reason: `limits declares no route ${charge.route}` }]),
  ];
};

const isPath = (text: string) => /^\/(?!\/)[^\\?#\s]*$/u.test(text);

const takesWholeSegments = (path: string) => path.split("/").every((segment) => segment === "*" || !segment.includes("*"));

const engineInputs = ["sections", "continuation", "intentId", "repeatOf", "fresh"];

export const checkPages = (document: RecipeDocument, { refuse, authorSchema }: Context) => {
  const css = (path: Path, select: string) => {
    const issue = cssIssueOf(select);
    if (issue !== undefined) refuse(path, issue);
  };

  const addressAt = (at: (...rest: Path) => Path, declaration: PageOperation | Press, paged: ReadonlyArray<string>, further: ReadonlyArray<readonly [Path, string]>) => {
    const { path, input, request } = declaration;
    const origin = normalizeOrigin(declaration.origin);
    if (origin === undefined) refuse(at("origin"), originReason);
    const issue = pathIssueOf(origin, path);
    if (issue !== undefined) refuse(at("path"), issue);
    const imported = authorSchema(at("input"), "call", input);
    for (const name of engineInputs) if (declaredOf(input).includes(name)) refuse(at("input", "properties", name), `${name} is a call control that the engine reserves`);
    const slots = request?.slots ?? {};
    const placed = new Set<string>();
    for (const [place, template] of [[at("path"), path] as const, ...queryTemplates(request?.query ?? [], at("request", "query")), ...further]) {
      for (const name of placeholders(template)) {
        placed.add(name);
        if (!Object.hasOwn(slots, name) && !paged.includes(name)) refuse(place, `the placeholder {${name}} names no declared slot`);
      }
    }
    for (const [name, slot] of Object.entries(slots)) {
      if (!placed.has(name)) refuse(at("request", "slots", name), `the slot ${name} stands in no template`);
      if (slot.from === "input") for (const found of inputIssuesOf(slot, input)) refuse(at("request", "slots", name, ...found.at), found.reason);
    }
    if ("effect" in declaration) for (const [name] of lookupSlots(declaration)) refuse(at("request", "slots", name), "a press takes no value of a lookup");
    for (const name of paged) if (!placed.has(name)) refuse(at("paging"), `the paging slot ${name} stands in no template`);
    for (const found of chargeIssuesOf(document, declaration)) refuse(at(...found.at), found.reason);
    return origin === undefined || imported === undefined ? undefined : { origin, input: imported };
  };

  const neededAt = (at: (...rest: Path) => Path, { needed }: Pick<Page, "needed">) =>
    needed?.forEach((path, index) => void ((isPath(path) && placeholders(path).length === 0 && takesWholeSegments(path)) || refuse(at("needed", index), "the path of a request starts with exactly one /, holds no placeholder, backslash, ? or #, and writes * for one whole segment of any text")));

  const pageAt = (at: (...rest: Path) => Path, page: Page, input: Json) => {
    if (page.press !== undefined) css(at("press"), page.press);
    if (Object.keys(page.regions).length === 0) refuse(at("regions"), "a page has at least one region");
    for (const [name, region] of Object.entries(page.regions)) {
      css(at("regions", name, "select"), region.select);
      (region.omit ?? []).forEach((select, index) => css(at("regions", name, "omit", index), select));
    }
    for (const [name, select] of Object.entries(page.fields ?? {})) css(at("fields", name), select);
    (page.links ?? []).forEach((link, index) => {
      if ("select" in link && link.select !== undefined) css(at("links", index, "select"), link.select);
      if ("path" in link) {
        const ids = placeholders(link.path);
        if (!isPath(link.path)) refuse(at("links", index, "path"), "a link path starts with exactly one / and holds no backslash, ? or #");
        else if (link.query === undefined ? ids.length !== 1 || ids[0] !== "id" : ids.length !== 0) refuse(at("links", index, "path"), "a link takes its id from one {id} in the path, or from the query value it names");
      }
      if ("outside" in link) (link.outside.unwrap ?? []).forEach(({ path }, position) => void (isPath(path) || refuse(at("links", index, "outside", "unwrap", position, "path"), "a link path starts with exactly one / and holds no backslash, ? or #")));
    });
    const landings = [...(page.landing ?? []).map((path, index) => [at("landing", index), path] as const), ...(page.absent ?? []).flatMap((sign, index) => ("landing" in sign ? [[at("absent", index, "landing"), sign.landing] as const] : []))];
    for (const [place, path] of landings) if (!isPath(path) || placeholders(path).length > 0 || !takesWholeSegments(path)) refuse(place, "a landing path starts with exactly one /, holds no backslash, ? or #, and writes * for one whole segment of any text");
    (page.absent ?? []).forEach((sign, index) => void ("select" in sign && css(at("absent", index, "select"), sign.select)));
    neededAt(at, page);
    const scrolls = (path: Path, select: string) => {
      css(path, select);
      if (select.trim().toLowerCase() === "body") refuse(path, "the element that scrolls is never body: write html for a page that scrolls in the window, or the element inside that scrolls");
    };
    if (page.scroll !== undefined) scrolls(at("scroll"), page.scroll);
    const { entries, quiet } = page;
    if (entries !== undefined && page.scroll !== undefined) refuse(at("scroll"), "a page with entries is scrolled as far as its list needs");
    if (entries !== undefined) {
      const preset = entries.limit === undefined ? undefined : fieldOf(input, entries.limit)?.["default"];
      if (preset !== undefined && !(typeof preset === "number" && Number.isSafeInteger(preset) && preset > 0)) refuse(at("entries", "limit"), `the default of ${entries.limit} is a positive integer`);
      css(at("entries", "select"), entries.select);
      if (entries.within !== undefined) scrolls(at("entries", "within"), entries.within);
      if (entries.button !== undefined) css(at("entries", "button"), entries.button);
      if (entries.button !== undefined && entries.within === undefined) refuse(at("entries", "within"), "a list with a button names the element that scrolls and holds the list and the button");
      if (entries.limit !== undefined && fieldOf(input, entries.limit)?.["type"] !== "integer") refuse(at("entries", "limit"), `the input declares no integer field ${entries.limit}`);
      if (entries.perLoad > entries.most) refuse(at("entries", "perLoad"), "one load brings at most as many entries as the whole list");
    }
    if (quiet !== undefined && quiet.forMs > quiet.withinMs) refuse(at("quiet", "forMs"), "the quiet time is at most the time that the page has to become quiet");
  };

  const pages = new Map<string, CompiledPage>();
  for (const [id, declaration] of Object.entries(document.pages ?? {})) {
    const at = (...rest: Path): Path => ["pages", id, ...rest];
    const { paging, cache, input } = declaration;
    if (Object.hasOwn(document.operations, id)) refuse(at(), `operations declares ${id} too`);
    const address = addressAt(at, declaration, paging?.kind === "pageNumber" ? [paging.page] : [], []);
    pageAt((...rest) => at("page", ...rest), declaration.page, input);
    (declaration.page.kept ?? []).forEach((name, index) => {
      if (filterOf(declaration, name) === undefined) refuse(at("page", "kept", index), `no query entry ${name} takes an input`);
    });
    if (cache !== undefined && lookupSlots(declaration).length > 0) refuse(at("cache"), "a page with a lookup is never cached");
    if (paging?.kind === "pager") css(at("paging", "within"), paging.within);
    if (paging !== undefined && declaration.page.entries === undefined) refuse(at("page", "entries"), "a page with further pages declares its entries, because a page that is not full is the last one");
    if (cache !== undefined && paging !== undefined) refuse(at("cache"), "a paged list is never cached");
    if (cache !== undefined) {
      if (own(document.entities, cache.entity) === undefined) refuse(at("cache", "entity"), `entities declares no ${cache.entity}`);
      if (declaredOf(input).join() !== cache.key || !requiredOf(input).includes(cache.key)) refuse(at("cache", "key"), `a cached page takes one required input field, the key ${cache.key}`);
    }
    if (address !== undefined) pages.set(id, { id, ...address, declaration });
  }

  const elementAt = (at: Path, { select }: Element) => css([...at, "select"], select);
  const rowAt = (at: Path, { select, link }: NonNullable<Press["row"]>, input: Json) => {
    css([...at, "select"], select);
    const [field, ...more] = placeholders(link);
    if (!isPath(link) || field === undefined || more.length > 0 || !declaredOf(input).includes(field)) refuse([...at, "link"], "the link of a row is a path with one {field} of the input");
  };
  const dialogAt = (at: Path, dialog: Dialog, input: Json) => {
    for (const name of ["shadow", "form", "question", "suggestion"] as const) {
      const select = dialog[name];
      if (select !== undefined) css([...at, name], select);
    }
    (dialog.label ?? []).forEach((select, index) => css([...at, "label", index], select));
    elementAt([...at, "next"], dialog.next);
    elementAt([...at, "submit"], dialog.submit);
    if (shareButton(dialog.next, dialog.submit)) refuse([...at, "submit"], "no button that goes on also submits: one selector for both needs texts, and no text of one is a text of the other");
    dialog.discard.forEach((step, index) => {
      if ("key" in step) return;
      elementAt([...at, "discard", index], step);
      if (shareButton(step, dialog.submit)) refuse([...at, "discard", index], "no button that discards also submits: one selector for both needs texts, and no text of one is a text of the other");
    });
    if (dialog.uncheck !== undefined) css([...at, "uncheck", "select"], dialog.uncheck.select);
    if (dialog.uncheck !== undefined && fieldOf(input, dialog.uncheck.unless)?.["type"] !== "boolean") refuse([...at, "uncheck", "unless"], `the input declares no boolean field ${dialog.uncheck.unless}`);
  };

  const presses = new Map<string, CompiledPress>();
  for (const [id, declaration] of Object.entries(document.presses ?? {})) {
    const at = (...rest: Path): Path => ["presses", id, ...rest];
    const { input, effect, form, submit, proof, row } = declaration;
    const write = effect === "write";
    const proofs: ReadonlyArray<readonly [Path, string]> = proof === undefined ? [] : [[at("proof", "path"), proof.path], ...queryTemplates((proof.query ?? []) as ReadonlyArray<QueryEntry>, at("proof", "query"))];
    const address = addressAt(at, declaration, [], proofs);
    neededAt(at, declaration);
    if (proof !== undefined) {
      const issue = pathIssueOf(normalizeOrigin(declaration.origin), proof.path);
      if (issue !== undefined) refuse(at("proof", "path"), issue);
      if ("row" in proof.shows) rowAt(at("proof", "shows", "row"), proof.shows.row, input);
      else elementAt(at("proof", "shows"), proof.shows);
    }
    if (write && document.auth.kind === "anonymous") refuse(at("effect"), "every operation of an anonymous recipe is a read");
    if (row !== undefined) rowAt(at("row"), row, input);
    (declaration.compare ?? []).forEach((comparison, index) => {
      css(at("compare", index, "select"), comparison.select);
      if (!declaredOf(input).includes(comparison.input)) refuse(at("compare", index, "input"), `the input declares no field ${comparison.input}`);
    });
    (declaration.ends ?? []).forEach((end, index) => elementAt(at("ends", index), end));
    declaration.open.forEach((element, index) => elementAt(at("open", index), element));
    if (submit !== undefined) elementAt(at("submit"), submit);
    (declaration.invalidates ?? []).forEach(({ entity, key }, index) => {
      if (own(document.entities, entity) === undefined) refuse(at("invalidates", index, "entity"), `entities declares no ${entity}`);
      if (!declaredOf(input).includes(key)) refuse(at("invalidates", index, "key"), `the input declares no field ${key}`);
    });
    form?.dialogs.forEach((dialog, index) => dialogAt(at("form", "dialogs", index), dialog, input));
    if (write && declaration.compare === undefined) refuse(at("compare"), "a changing press compares the page with the input before it submits");
    if (write && proof === undefined) refuse(at("proof"), "a changing press names the page that shows its success");
    if (write && (form === undefined) === (submit === undefined)) refuse(at("submit"), "a changing press submits a form or presses one element");
    if (!write && (submit !== undefined || proof !== undefined)) refuse(at(submit === undefined ? "proof" : "submit"), "a reading press submits nothing");
    if (!write && form === undefined) refuse(at("form"), "a reading press reads a form");
    if (!write && declaration.invalidates !== undefined) refuse(at("invalidates"), "a read invalidates nothing");
    if (!write && declaration.repeatable !== undefined) refuse(at("repeatable"), "a read is never held, so only a write is repeatable");
    const answers = form?.answers === undefined ? undefined : fieldOf(input, form.answers)?.["additionalProperties"];
    if (write && form !== undefined && form.answers === undefined) refuse(at("form", "answers"), "a form that is submitted names the input field with its answers");
    if (form?.answers !== undefined && !(isObject(answers) && answers["type"] === "string")) refuse(at("form", "answers"), `the input field ${form.answers} holds one text per field label, as an object with additionalProperties of the type string`);
    if (address !== undefined) presses.set(id, { id, ...address, declaration });
  }
  return { pages, presses };
};

export const lookupSlots = ({ request }: Pick<PageOperation, "request">) => Object.entries(request?.slots ?? {}).flatMap(([name, slot]) => (slot.from === "lookup" ? [[name, slot] as const] : []));

export const filterOf = ({ request }: Pick<PageOperation, "request">, name: string) => {
  const entry = (request?.query ?? []).find((found) => found.name === name);
  const slots = entry === undefined ? [] : queryTemplates([entry], []).flatMap(([, template]) => placeholders(template));
  return slots.map((slot) => own(request?.slots, slot)).find((slot) => slot !== undefined);
};

const shareButton = (left: Element, right: Element) =>
  left.select.trim() === right.select.trim() && (left.text === undefined || right.text === undefined || left.text.some((text) => right.text?.some((other) => other.trim() === text.trim())));

export const regionOf = (page: Pick<Page, "regions"> | undefined, region: string | undefined): string | undefined => {
  const names = Object.keys(page?.regions ?? {});
  return region === undefined ? (names.length === 1 ? names[0] : undefined) : names.find((name) => name === region);
};

export const checkTasks = (document: RecipeDocument, { refuse, operations, changes }: TaskContext) => {
  const placed = Object.entries(document.tools).flatMap(([tool, { task, given }]) => [[["tools", tool, "task"], task] as const, ...(given === undefined ? [] : [[["tools", tool, "given", "task"], given.task] as const])]);
  const uniqueOf = (id: string) => Object.entries(operations.get(id)?.declaration.request?.slots ?? {}).flatMap(([name, slot]) => (slot.from === "unique" ? [`${name} (${slot.as})`] : [])).toSorted();
  const [firstUnique = []] = placed.flatMap(([, task]) => (task.kind === "write" && task.message !== undefined ? [uniqueOf(task.write)] : [])).filter((values) => values.length > 0);

  const showing = (at: Path, name: string) => {
    const shown = own(document.tools, name);
    if (shown === undefined) refuse(at, `the recipe declares no tool ${name}`);
    else if (changes(shown.task)) refuse(at, `${name} changes something, and the tool that shows a change only reads`);
  };

  const pageTask = (at: Path, { page, region }: Pick<PageTask, "page" | "region">) => {
    const declared = own(document.pages, page);
    if (declared === undefined) refuse([...at, "page"], `pages declares no ${page}`);
    else if (regionOf(declared.page, region) === undefined) refuse([...at, "region"], region === undefined ? `the page ${page} has several regions, so the task names one` : `the page ${page} has no region ${region}`);
    return declared;
  };

  const lookupOf = (at: Path, { page, lookup }: PageTask) => {
    const declared = own(document.pages, page);
    const slots = declared === undefined ? [] : lookupSlots(declared);
    if (lookup === undefined) {
      if (slots.length > 0) refuse([...at, "lookup"], `the page ${page} takes a value of a lookup, and the task names none`);
      return;
    }
    if (declared !== undefined && slots.length === 0) refuse([...at, "lookup"], `no slot of the page ${page} takes a value of the lookup`);
    const operation = operations.get(lookup.operation)?.declaration;
    if (operation === undefined) return;
    if (declaredOf(operation.input).join() !== lookup.when) refuse([...at, "lookup", "when"], `the lookup takes one input field, ${lookup.when}`);
    for (const [name, slot] of slots) if (!declaredOf(operation.output.schema).includes(slot.field)) refuse(["pages", page, "request", "slots", name, "field"], `the lookup returns no field ${slot.field}`);
  };

  const sectionsTask = (at: Path, { head, sections, default: first, class: charged }: SectionsTask) => {
    const named = Object.entries(sections).map(([name, section]) => [name, pageTask([...at, "sections", name], section)] as const);
    if (named.length === 0) refuse([...at, "sections"], "a tool with sections has at least one");
    for (const [name, page] of named) {
      if (page === undefined) continue;
      if (page.paging !== undefined) refuse([...at, "sections", name, "page"], "a section has one page, so its page declares no paging");
      if (lookupSlots(page).length > 0) refuse([...at, "sections", name, "page"], "a section takes no value of a lookup");
      if (!declaredOf(page.input).includes(head.input)) refuse([...at, "sections", name, "page"], `the page declares no input field ${head.input}`);
    }
    first.forEach((name, index) => {
      if (!Object.hasOwn(sections, name)) refuse([...at, "default", index], `the tool has no section ${name}`);
      else if (first.indexOf(name) !== index) refuse([...at, "default", index], `the section ${name} is named twice`);
    });
    if (["sections", "notRead", "next"].includes(head.as)) refuse([...at, "head", "as"], `${head.as} is a field of the answer already`);
    if (charged !== undefined && own(document.limits.classes, charged) === undefined) refuse([...at, "class"], `limits declares no action class ${charged}`);
    if ("operation" in head) {
      const operation = operations.get(head.operation);
      if (operation === undefined) return;
      if (fieldOf(operation.declaration.output.schema, head.id)?.["type"] !== "string") refuse([...at, "head", "id"], `the operation ${head.operation} returns no text field ${head.id}`);
      else if (!requiredOf(operation.declaration.output.schema).includes(head.id)) refuse([...at, "head", "id"], `the operation ${head.operation} always returns ${head.id}`);
      if (declaredOf(operation.declaration.input).includes(head.input)) refuse([...at, "head", "input"], `the operation ${head.operation} supplies ${head.input}, so it takes no input of that name`);
    } else {
      if (first.length === 0) refuse([...at, "default"], "a tool whose head comes from the input reads at least one section by default");
      const { name } = head;
      if (name !== undefined && !named.some(([, page]) => Object.hasOwn(page?.page.fields ?? {}, name))) refuse([...at, "head", "name"], `no page of the tool has a field ${name}`);
    }
  };

  const writeTask = (at: Path, { live, write: id, message }: WriteTask) => {
    const write = operations.get(id)?.declaration;
    if (write !== undefined && !(write.outcomes ?? []).some(({ outcome }) => outcome === "committed")) refuse([...at, "write"], `${id} declares a committed outcome, the reply that proves the change`);
    const inputs = new Set([...declaredOf(write?.input ?? null), ...declaredOf(live === undefined ? null : (operations.get(live.operation)?.declaration.input ?? null))]);
    const taken = (path: Path, name: string) => void (write === undefined || inputs.has(name) || refuse(path, `the task declares no input field ${name}`));
    const declaration = live === undefined ? undefined : operations.get(live.operation)?.declaration;
    if (live !== undefined && declaration !== undefined) {
      const liveAt: Path = [...at, "live"];
      const schema = declaration.output.schema;
      const listed = isObject(schema) && schema["type"] === "array";
      const row: Json = listed ? { ...(isObject(schema["items"]) ? schema["items"] : {}), ...(schema["$defs"] === undefined ? {} : { $defs: schema["$defs"] }) } : schema;
      const derived: ReadonlyArray<string> = live.others === undefined ? [] : otherFields;
      const sentLive = Object.values(write?.request?.slots ?? {}).flatMap((slot) => (slot.from === "role" && slot.role === "live" ? [slot.field] : []));
      const given = (path: Path, name: string) => void (declaredOf(row).includes(name) || derived.includes(name) || refuse(path, `the live read returns no field ${name}`));
      if (live.others !== undefined) {
        const { list, id: key, name } = live.others;
        const everybody = fieldOf(row, list)?.["items"];
        const textAt = (field: string) => everybody !== undefined && fieldOf(everybody, field)?.["type"] === "string";
        if (!textAt(key) || !requiredOf(everybody ?? null).includes(key)) refuse([...liveAt, "others", "id"], `each entry of ${list} always has a text field ${key}`);
        if (!textAt(name)) refuse([...liveAt, "others", "name"], `the entries of ${list} have no text field ${name}`);
        for (const field of otherFields) if (declaredOf(row).includes(field)) refuse([...liveAt, "others"], `the engine adds the field ${field}, so the live read returns none of that name`);
      }
      if (listed !== (live.row !== undefined)) refuse([...liveAt, "row"], listed ? "a live read that returns a list names the row of the change" : "a live read that returns one object has no rows");
      if (live.row !== undefined) given([...liveAt, "row", "field"], live.row.field);
      if (live.row !== undefined) taken([...liveAt, "row", "input"], live.row.input);
      if (declaration.paging !== undefined || (declaration.cache?.maxAge ?? own(document.entities, declaration.output.entity ?? "")?.maxAge ?? 0) !== 0) refuse([...liveAt, "operation"], "the live read is neither cached nor paged, so it always shows the present state");
      live.targets.forEach(({ compare, to }, index) => {
        const targetAt: Path = [...liveAt, "targets", index];
        compare.forEach((comparison, position) => {
          given([...targetAt, "compare", position, "field"], comparison.field);
          if ("input" in comparison) taken([...targetAt, "compare", position, "input"], comparison.input);
        });
        if (!compare.some((comparison) => "input" in comparison)) refuse([...targetAt, "compare"], "a target compares at least one input with the live read");
        if (to !== undefined) given([...targetAt, "to"], to);
        if (to !== undefined && declaredOf(row).includes(to) && (fieldOf(row, to)?.["type"] !== "string" || !requiredOf(row).includes(to))) refuse([...targetAt, "to"], `the live read always returns the recipient ${to} as a text`);
        if (to !== undefined && write !== undefined && !sentLive.includes(to) && !(derived.includes(to) && sentLive.length > 0)) refuse([...targetAt, "to"], `${id} sends no value of the live field ${to}, so the change may reach another one than the one compared`);
        if ((to === undefined) !== (message === undefined)) refuse([...targetAt, "to"], message === undefined ? "a recipient belongs to a message" : "each target of a message names the live field with the recipient");
      });
      (live.ends ?? []).forEach((end, index) => given([...liveAt, "ends", index, "field"], end.field));
    }
    if (message === undefined || write === undefined) return;
    const slots = Object.values(write.request?.slots ?? {});
    if (live === undefined) refuse([...at, "live"], "a message reads its recipient right before it is sent");
    if (fieldOf(write.input, message.text)?.["type"] !== "string" || !slots.some((slot) => slot.from === "input" && slot.field === message.text)) refuse([...at, "message", "text"], `${id} sends no text field ${message.text} of its input`);
    showing([...at, "message", "read"], message.read);
    const unique = uniqueOf(id);
    if (unique.length === 0) refuse([...at, "message"], `${id} sends a unique value, by which the site can drop a second copy of the message`);
    else if (unique.join() !== firstUnique.join()) refuse([...at, "message"], `${id} sends its unique value as ${unique.join(", ")}, and another message of the recipe as ${firstUnique.join(", ")}. A message that is sent again through the other one keeps its value only under the same name and kind`);
    if (write.repeatable !== undefined) refuse([...at, "message"], `${id} is repeatable, and an equal message is held`);
  };

  const pressTask = (at: Path, { press, read }: PressTask) => {
    const declared = own(document.presses, press);
    if (declared === undefined) refuse([...at, "press"], `presses declares no ${press}`);
    if (read !== undefined) showing([...at, "read"], read);
    if (read !== undefined && declared !== undefined && (declared.effect === "read" || declared.repeatable === true)) refuse([...at, "read"], `${press} is never asked about after a lost reply`);
  };

  for (const [at, task] of placed) {
    if (task.kind === "page") pageTask(at, task);
    if (task.kind === "page") lookupOf(at, task);
    if (task.kind === "sections") sectionsTask(at, task);
    if (task.kind === "write") writeTask(at, task);
    if (task.kind === "press") pressTask(at, task);
  }
};
