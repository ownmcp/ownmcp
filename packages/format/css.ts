export const cssLength = 500;

const ident = /-?[A-Za-z_][A-Za-z0-9_-]*/y;
const attribute = /\[\s*-?[A-Za-z_][A-Za-z0-9_-]*\s*(?:[~|^$*]?=\s*(?:"[^"\\\r\n\f]*"|'[^'\\\r\n\f]*'|-?[A-Za-z_][A-Za-z0-9_-]*)\s*(?:\s[iIsS]\s*)?)?\]/y;
const position = /\(\s*(?:odd|even|[1-9]\d{0,3})\s*\)/y;
const combinator = /\s*[>+~]\s*|\s+(?![,)]|$)/y;
const plain = new Set(["first-child", "last-child", "only-child", "first-of-type", "last-of-type", "only-of-type", "checked", "disabled", "enabled"]);
const listed = new Set(["is", "where", "not", "has"]);

class Refused {
  constructor(readonly reason: string) {}
}

export const cssIssueOf = (text: string): string | undefined => {
  if (text.length > cssLength) return `the selector has ${text.length} characters, above the limit of ${cssLength}`;
  let index = 0;
  const take = (pattern: RegExp) => {
    pattern.lastIndex = index;
    const found = pattern.exec(text)?.[0];
    if (found !== undefined) index += found.length;
    return found;
  };
  const refuse = (): never => {
    throw new Refused(index >= text.length ? "the selector ends too early" : `the selector is not understood at ${JSON.stringify(text.slice(index, index + 20))}`);
  };
  const expect = (mark: string) => {
    if (text[index] !== mark) refuse();
    index += 1;
  };
  const pseudo = (inHas: boolean) => {
    const start = index;
    expect(":");
    const name = take(ident);
    if (name !== undefined && plain.has(name)) return;
    if (name === "nth-of-type" || name === "nth-child") {
      if (take(position) === undefined) refuse();
      return;
    }
    if (name === undefined || !listed.has(name) || (name === "has" && inHas)) {
      index = start;
      refuse();
    }
    expect("(");
    list(inHas || name === "has", name === "has");
    expect(")");
  };
  const compound = (inHas: boolean) => {
    const start = index;
    if (text[index] === "*") index += 1;
    else take(ident);
    for (;;) {
      const mark = text[index];
      if (mark === "#" || mark === ".") {
        index += 1;
        if (take(ident) === undefined) refuse();
      } else if (mark === "[") {
        if (take(attribute) === undefined) refuse();
      } else if (mark === ":") pseudo(inHas);
      else break;
    }
    if (index === start) refuse();
  };
  const list = (inHas: boolean, relative: boolean): void => {
    do {
      take(/\s*/y);
      if (relative) take(/[>+~]\s*/y);
      compound(inHas);
      while (take(combinator) !== undefined) compound(inHas);
      take(/\s*/y);
    } while (take(/,/y) !== undefined);
  };
  try {
    list(false, false);
    return index === text.length ? undefined : refuse();
  } catch (error) {
    if (error instanceof Refused) return error.reason;
    throw error;
  }
};
