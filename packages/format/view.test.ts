import { describe, expect, test } from "bun:test";
import { checkStyleSheet, compileTemplate, isolateDirection, isolateLanguage, type ViewRejection, ViewRejected } from "./view.ts";

const rejection = (run: () => unknown): ViewRejection | undefined => {
  try {
    run();
    return undefined;
  } catch (error) {
    if (error instanceof ViewRejected) return error.reason;
    throw error;
  }
};

const template = (source: string) => rejection(() => compileTemplate(source));
const sheet = (source: string) => rejection(() => checkStyleSheet(source));

const pixel = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAwS2OUAAAAABJRU5ErkJggg==";

describe("the view template grammar", () => {
  test("passes bdi, lang, dir and an embedded raster image", () => {
    const source = `<p lang="ar" dir="rtl"><bdi lang="en" dir="ltr">Ada</bdi><bdi dir="auto" lang="">x</bdi><img src="${pixel}" alt="" width="1" height="1"></p>`;
    expect(compileTemplate(source).html).toBe(source);
  });

  test.each([
    ["a script element", "<script>alert(1)</script>", "script-element"],
    ["an uppercase script element", '<SCRIPT src="x.js"></SCRIPT>', "script-element"],
    ["an inline event handler", '<img src="x" onerror="alert(1)">', "event-handler"],
    ["an inline event handler in mixed case", '<p onClick="alert(1)">x</p>', "event-handler"],
    ["srcdoc", '<iframe srcdoc="&lt;script&gt;alert(1)&lt;/script&gt;"></iframe>', "srcdoc"],
    ["a javascript: address", '<a href="javascript:alert(1)">x</a>', "javascript-address"],
    ["a javascript: address behind a character reference and a tab", '<a href="java&#9;script&#58;alert(1)">x</a>', "javascript-address"],
    ["a data: address outside an image", '<a href="data:text/html,hi">x</a>', "data-address"],
    ["a data: address of an image that is no raster", '<img src="data:image/svg+xml;base64,PHN2Zz4=">', "data-address"],
    ["a form action", '<form action="https://example.com/collect"></form>', "form-action"],
    ["a remote image", '<img src="https://example.com/a.png">', "external-reference"],
    ["a relative image address", '<img src="a.png">', "external-reference"],
    ["a link to another origin", '<a href="//example.com">x</a>', "external-reference"],
    ["an image address with a control character behind a character reference", '<img src="d&#1;ata:image/png;base64,iVBORw0K">', "markup"],
    ["an image address with a literal control character", '<img src="d\u0001ata:image/png;base64,iVBORw0K">', "markup"],
    ["an embedded image with a space inside its data", '<img src="data:image/png;base64,iVBO Rw0K">', "data-address"],
    ["an embedded image behind leading whitespace", '<img src=" data:image/png;base64,iVBORw0K">', "data-address"],
    ["a binding with three braces", "<p>{{{ headline }}}</p>", "unescaped-binding"],
    ["a binding with an ampersand", "<p>{{& headline }}</p>", "unescaped-binding"],
    ["a binding inside an attribute", '<p title="{{ headline }}">x</p>', "attribute-binding"],
    ["an element outside the allowlist", "<button>x</button>", "element"],
    ["an attribute outside the allowlist", '<p style="color: red">x</p>', "attribute"],
    ["a direction outside ltr, rtl and auto", '<bdi dir="up">x</bdi>', "attribute-value"],
    ["a comment", "<p><!-- x --></p>", "markup"],
    ["an unquoted attribute", "<p class=x>y</p>", "markup"],
    ["an unclosed element", "<p>x", "markup"],
    ["a bare ampersand", "<p>R&D</p>", "markup"],
  ] as const)("rejects %s", (_, source, reason) => {
    expect(template(source)).toBe(reason);
  });

  test("puts each bound field in its own bdi with an unknown language and an automatic direction", () => {
    expect(compileTemplate('<p class="row">{{ displayName }} has {{count}} connections &amp; "more"</p>')).toEqual({
      html: '<p class="row"><bdi data-field="displayName" lang="" dir="auto"></bdi> has <bdi data-field="count" lang="" dir="auto"></bdi> connections &amp; "more"</p>',
      fields: ["displayName", "count"],
    });
  });
});

describe("the view style sheet grammar", () => {
  test("passes local values, custom properties and media queries", () => {
    expect(sheet(".a { color: var(--color-text-primary, rgb(0, 0, 0)); width: calc(100% - 2px); } @media (max-width: 360px) { .a { display: none; } }")).toBeUndefined();
  });

  test.each([
    ["a remote url()", ".a { background: url(https://example.com/a.png); }", "css-remote"],
    ["an uppercase URL()", ".a { background: URL('a.png'); }", "css-remote"],
    ["@import", '@import "https://example.com/a.css";', "css-remote"],
    ["image-set()", ".a { background: image-set('a.png' 1x); }", "css-remote"],
    ["an escaped url", ".a { background: u\\72l(a.png); }", "css-escape"],
    ["@font-face", "@font-face { font-family: x; }", "css-at-rule"],
    ["a closing style tag", ".a { color: red; } </style><script>alert(1)</script>", "css-markup"],
    ["a function outside the allowlist", ".a { width: expression(alert(1)); }", "css-function"],
  ] as const)("rejects %s", (_, source, reason) => {
    expect(sheet(source)).toBe(reason);
  });
});

describe("two megabytes from an author", () => {
  const size = 2_000_000;

  test.each([
    ["a run of letters in a style sheet", () => sheet(`/*${"a".repeat(size)}*/`), undefined],
    ["a run of digits in a style sheet", () => sheet(`/*${"1".repeat(size)}*/`), undefined],
    ["elements without a binding", () => template("<br>".repeat(size / 4)), undefined],
    ["bindings without an element", () => template("{{ a }}".repeat(size / 7)), undefined],
    ["elements that stay open", () => template("<b>".repeat(size / 3)), "markup"],
  ] as const)(
    "with %s is checked within ten seconds",
    (_, check, reason) => {
      expect(check()).toBe(reason);
    },
    10_000,
  );

  test("rejects an address behind a number and behind a letter outside ASCII", () => {
    expect([sheet(".a { background: 1url(a.png); }"), sheet(".a { background: éurl(a.png); }")]).toEqual(["css-remote", "css-remote"]);
  });
});

describe("the isolate of a bound value", () => {
  test("keeps a well-formed language and a declared direction", () => {
    expect([isolateLanguage("ar"), isolateDirection("rtl")]).toEqual(["ar", "rtl"]);
  });

  test("sets an unknown language to empty and an unknown direction to auto", () => {
    expect([isolateLanguage("not a tag!"), isolateLanguage(undefined), isolateDirection("sideways"), isolateDirection(undefined)]).toEqual(["", "", "auto", "auto"]);
  });
});
