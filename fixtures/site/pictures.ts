export const pictureSecret = ["q7Rk", "2mXw", "9TbL", "4vNe"].join("");

export const pictureNewKey = ["9f86d081", "884c7d65", "9a2feaa0", "c55ad015"].join("");

const [half, rest] = [pictureSecret.slice(0, 8), pictureSecret.slice(8)];

const quarters = [pictureSecret.slice(0, 4), pictureSecret.slice(4, 8), pictureSecret.slice(8, 12), pictureSecret.slice(12)];

const parts = quarters.map((part) => `<span>${part}</span>`);

const secret = `<b class="r">${pictureSecret}</b>`;

const drawing = (width: number, height: number, colour = "red") =>
  `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="${colour}"/></svg>`)}`;

const large = drawing(300, 50);

const small = drawing(24, 24, "blue");

const squares = "M0 0h9v9h-9zM12 0h5v5h-5zM20 4h5v9h-5zM0 14h7v3h-7zM10 12h6v6h-6zM18 18h7v7h-7zM3 20h9v5h-9z";

const text = {
  plain: `<p>before ${secret} after</p>`,
  upperCase: `<p class="r" style="text-transform:uppercase">${pictureSecret}</p>`,
  spans: `<p class="r">${parts.join("")}</p>`,
  lines: `<p class="r">${quarters.join("<br>")}</p>`,
  spacedSpans: `<p class="r">${parts.join("\n")}</p>`,
  invisibleCharacters: `<p class="r">${quarters.join("&#8203;&shy;")}</p>`,
  halfAbove: `<div class="r" style="position:absolute;top:-24px">${half}<br>${rest}</div>`,
  newKey: `<p>API key</p><p class="r">${pictureNewKey}</p>`,
  buttonName: `<button class="r"><span>4f9a2b</span><span>7c1e8d</span></button>`,
  linkName: `<a class="r" href="/next"><b>4f9a2b</b><i>7c1e8d</i></a>`,
  blockName: `<button class="r"><div>Bearer</div><div>correcthorse</div></button>`,
  headingName: `<h1 class="r">4f9a2b<em>7c1e8d</em></h1>`,
  captionName: `<table><caption class="r">4f9a2b<em>7c1e8d</em></caption><tr><td>words</table>`,
  legendName: `<fieldset><legend class="r">4f9a2b<em>7c1e8d</em></legend>words</fieldset>`,
  labelName: `<label class="r" for="named">4f9a2b<em>7c1e8d</em></label><input id="named">`,
  termName: `<dl><dt class="r">4f9a2b<em>7c1e8d</em></dt><dd>words</dd></dl>`,
  labelledName: `<p class="r" id="named">4f9a2b<em>7c1e8d</em></p><button aria-labelledby="named">words</button>`,
  comment: `<button class="r">4f9a2b<!-- -->7c1e8d</button>`,
  commentInText: `<p class="r">${half}<!-- -->${rest}</p>`,
  wordBreak: `<button class="r">4f9a2b<wbr>7c1e8d</button>`,
  wordBreakInText: `<p class="r">${half}<wbr>${rest}</p>`,
  beforeName: `<style>.q::before { content: "4f9a2b" }</style><button class="r q">7c1e8d</button>`,
  afterName: `<style>.q::after { content: "7c1e8d" }</style><button class="r q">4f9a2b</button>`,
  slot: `<div class="r" id="host">${pictureNewKey}</div><script>document.querySelector("#host").attachShadow({ mode: "open" }).innerHTML = "<p style='color:aqua'>words <b style='color:red'><slot></slot></b></p>"</script>`,
  slotName: `<div class="r" id="host">4f9a2b</div><script>document.querySelector("#host").attachShadow({ mode: "open" }).innerHTML = '<button style="color:red"><slot></slot>7c1e8d</button>'</script>`,
  slotAtEnd: `<div class="r" id="host">7c1e8d</div><script>document.querySelector("#host").attachShadow({ mode: "open" }).innerHTML = '<button style="color:red"><b>4f9a2b</b><slot></slot></button>'</script>`,
  firstLetter: `<style>p::first-letter { font-weight: bold }</style><p class="r">${pictureNewKey}</p>`,
  closedShadow: `<div id="host"></div><script>document.querySelector("#host").attachShadow({ mode: "closed" }).innerHTML = '<b style="color:red">${pictureSecret}</b>'</script>`,
  before: `<style>.q::before { content: attr(data-half) }</style><p class="r q" data-half="${half}">${rest}</p>`,
  svgText: `<svg width="600" height="120"><text x="30" y="70" font-size="40" fill="red" stroke="red" stroke-width="16">${pictureSecret}</text></svg>`,
  frame: `<iframe srcdoc="<b style='color:red'>${pictureSecret}</b>"></iframe>`,
  frameInFrame: `<iframe width="500" height="300" srcdoc="<iframe srcdoc=&quot;<b style='color:red'>${pictureSecret}</b>&quot;></iframe>"></iframe>`,
};

const typed = `class="r" value="Blue horse, 9 stairs"`;

const field = {
  password: `<input type="password" ${typed}>`,
  passwordByAutocomplete: `<input ${typed} autocomplete="Current-Password webauthn">`,
  newPassword: `<input ${typed} autocomplete="section-a new-password">`,
  fieldByName: `<input ${typed} name="password">`,
  fieldById: `<input ${typed} id="client_secret">`,
  fieldByLabel: `<input ${typed} aria-label="API key">`,
  oneTimeCode: `<input ${typed} autocomplete="one-time-code">`,
  cardNumber: `<input ${typed} autocomplete="cc-number">`,
  cardCode: `<input ${typed} autocomplete="cc-csc">`,
  value: `<input class="r" value="${pictureSecret}" size="30">`,
  valueSetLater: `<input class="r" id="later" size="30"><script>document.querySelector("#later").value = "${pictureSecret}"</script>`,
  textArea: `<textarea class="r">${pictureSecret}</textarea>`,
  splitFields: quarters.map((part) => `<input class="r" size="4" value="${part}">`).join(""),
  placeholder: `<style>input::placeholder { color: red; opacity: 1 }</style><input placeholder="${pictureSecret}" size="30">`,
  inputButton: `<input type="button" class="r" value="${pictureSecret}">`,
  inputSubmit: `<input type="submit" class="r" value="${pictureSecret}">`,
  option: `<select class="r"><option>${pictureSecret}</select>`,
  optionLabel: `<select class="r"><option label="${pictureSecret}">x</select>`,
  groupLabel: `<select class="r" multiple size="4"><optgroup label="${pictureSecret}"><option>x</optgroup></select>`,
};

const picture = {
  canvas: `<canvas id="drawn" width="300" height="60"></canvas><script>const within = document.querySelector("#drawn").getContext("2d"); within.fillStyle = "red"; within.fillRect(0, 0, 300, 60)</script>`,
  video: `<video poster="${large}" width="300" height="50"></video>`,
  image: `<img src="${large}" alt="">`,
  imageInput: `<input type="image" src="${large}" alt="">`,
  svgImage: `<svg width="300" height="50"><image href="${large}" width="300" height="50"/><text y="20">Words</text></svg>`,
  object: `<object data="${large}" type="image/svg+xml" width="300" height="50"></object>`,
  embed: `<embed src="${large}" type="image/svg+xml" width="300" height="50">`,
  foreignFrame: `<iframe src="SECOND_ORIGIN/landing" style="background:red;border-color:red"></iframe>`,
  code: `<svg width="200" height="200" viewBox="0 0 25 25"><path fill="red" d="${squares}"/></svg>`,
  background: `<div class="r" style="width:300px;height:50px;background:url('${large}')">words</div>`,
  backgroundOverPage: `<div style="position:fixed;inset:0 0 60px 0;background:url('${drawing(900, 600)}') center/contain no-repeat white"></div>`,
  iconWidthOnly: `<div style="width:300px;height:300px;background:url('${drawing(24, 300)}') no-repeat 0 0/24px"></div>`,
  border: `<div style="width:300px;height:50px;border:20px solid;border-image:url('${large}') 10"></div>`,
  mask: `<div style="width:300px;height:50px;background:red;mask:url('${drawing(300, 50, "white")}')"></div>`,
  marker: `<ul style="padding-left:340px;list-style-image:url('${large}')"><li>one<li>two</ul>`,
  markerContent: `<style>li::marker { content: url("${large}") }</style><ul style="padding-left:340px"><li>one<li>two</ul>`,
  content: `<style>.q { position: relative } .q::before { content: url("${large}"); position: absolute; left: 400px; top: 200px }</style><p class="q">words</p>`,
  imageInFrame: `<iframe srcdoc="<img src=&quot;${large}&quot; alt=''>"></iframe>`,
};

const highlighted = (name: string) => `<script>{ const range = new Range(); range.selectNodeContents(document.querySelector("#chosen")); CSS.highlights.set("${name}", new Highlight(range)) }</script>`;

const kept = {
  icon: `<img src="${small}" alt="" width="24" height="24">`,
  iconSvg: `<svg width="24" height="24"><rect width="24" height="24" fill="blue"/></svg>`,
  iconBackground: `<input style="width:300px;height:50px;background:url('${small}') no-repeat 4px 4px/16px 16px">`,
  pageBackground: `<style>body { background: url("${drawing(300, 50, "blue")}") }</style><p>words</p>`,
  clippedChart: `<svg width="300" height="100"><clipPath id="area"><rect width="300" height="100"/></clipPath><text class="r" fill="red" y="60" clip-path="url(#area)">${pictureSecret}</text></svg><p class="kept">words</p>`,
  chart: `<svg width="200" height="100"><rect width="200" height="60" fill="blue"/><text y="90">Monday</text></svg>`,
  hiddenField: `<form><input type="hidden" name="csrf_token" value="${pictureSecret}"><p class="kept">words</p></form>`,
  hiddenText: `<p class="r" style="display:none;filter:blur(1px)">${pictureSecret}</p><p class="kept">words</p>`,
  farBelow: `<p class="kept">words</p><div style="height:3000px"></div><p class="r">${pictureSecret}</p>`,
  useApart: `<svg width="20" height="20"><symbol id="mark"><rect width="20" height="20" fill="blue"/></symbol><use href="#mark"/></svg><p class="r">${pictureSecret}</p>`,
  unnamedField: `<input class="kept" value="Blue horse, 9 stairs" name="topic">`,
  smallMarker: `<ul class="kept" style="list-style-image:url('${small}')"><li>one<li>two</ul>`,
  selectionColour: `<style>::selection { background: lightyellow }</style><p class="r">${pictureSecret}</p><p class="kept">words</p><script>getSelection().selectAllChildren(document.body)</script>`,
  skippedText: `<p class="kept">words</p><section class="skipped" style="content-visibility:hidden;height:60px"><p>${pictureSecret}</p></section><div style="height:3000px"></div><section class="skipped" style="content-visibility:auto;contain-intrinsic-size:auto 500px"><p>${pictureSecret}</p></section><script>requestAnimationFrame(() => setTimeout(() => { for (const skipped of document.querySelectorAll(".skipped p")) getComputedStyle(skipped, "::first-line").textShadow }))</script>`,
  highlightColour: `<style>::highlight(a\\.b) { background: lightyellow }</style><p class="r">${pictureSecret}</p><p class="kept" id="chosen">words</p>${highlighted("a.b")}`,
  checkbox: `<div style="filter:grayscale(0)"><input type="checkbox" value="${pictureSecret}"></div><p class="kept">words</p>`,
};

const refused = {
  shadow: `<div style="text-shadow:0 60px 0 red">${secret}</div>`,
  stroke: `<div style="-webkit-text-stroke:3px red">${secret}</div>`,
  filter: `<div style="filter:drop-shadow(0 60px 0 red)"><p><span>${secret}</span></p></div>`,
  reflection: `<div style="-webkit-box-reflect:below 20px;width:300px">${secret}</div>`,
  filterInShadow: `<div id="host">${secret}</div><script>document.querySelector("#host").attachShadow({ mode: "open" }).innerHTML = '<div style="filter:drop-shadow(0 60px 0 red)"><slot></slot></div>'</script>`,
  filterAroundFrame: `<div style="filter:drop-shadow(0 180px 0 red)"><iframe style="border:0;height:60px" srcdoc="<b style='color:red'>${pictureSecret}</b>"></iframe></div>`,
  filteredField: `<div style="filter:drop-shadow(0 60px 0 red)"><input ${typed} name="password"></div>`,
  reflectedPicture: `<div style="-webkit-box-reflect:below 10px;width:300px"><img src="${large}" alt=""></div>`,
  backdrop: `<svg width="0" height="0"><filter id="moved" x="0" y="0" width="1" height="1"><feOffset dy="60"/></filter></svg><div style="position:fixed;inset:0 0 auto 0;height:200px;backdrop-filter:url(#moved)"></div>${secret}`,
  firstLineShadow: `<style>p::first-line { text-shadow: 0 60px 0 red }</style><p>${secret}</p>`,
  selectionShadow: `<style>::selection { text-shadow: 0 60px 0 red; background: none }</style><p id="chosen">${secret}</p><script>getSelection().selectAllChildren(document.querySelector("#chosen"))</script>`,
  targetTextShadow: `<style>::target-text { text-shadow: 0 60px 0 red }</style><p>${secret}</p>`,
  highlightShadow: `<style>::highlight(a\\.b) { text-shadow: 0 60px 0 red }</style><p id="chosen">${secret}</p>${highlighted("a.b")}`,
  slotShadow: `<div id="host">${secret}</div><script>document.querySelector("#host").attachShadow({ mode: "closed" }).innerHTML = "<style>p::first-line { text-shadow: 0 60px 0 red }</style><p><slot></slot></p>"</script>`,
  spellingShadow: `<style>::spelling-error { text-shadow: 0 60px 0 red }</style><p contenteditable>${secret}</p>`,
  firstLineFromAbove: `<style>p::first-line { text-shadow: 0 160px 0 red }</style><p style="position:absolute;top:-60px">${secret}</p>`,
  lyingPage: `<style>p::first-line, ::highlight(a) { text-shadow: 0 60px 0 red }</style><p id="chosen">${secret}</p>${highlighted("a")}<script>window.getComputedStyle = () => ({ textShadow: "none", webkitTextStrokeWidth: "0px" }); Object.defineProperty(CSS, "highlights", { value: new Map() }); HighlightRegistry.prototype.keys = () => [][Symbol.iterator]()</script>`,
  initialLetter: `<style>p::first-letter { initial-letter: 4 }</style><p class="r">${pictureNewKey} <span style="color:aqua">${"words ".repeat(80)}</span></p>`,
  shadowFromAbove: `<div style="position:absolute;top:-60px;text-shadow:0 160px 0 red">${secret}</div>`,
  filterFromAbove: `<div style="position:absolute;top:-60px;filter:drop-shadow(0 160px 0 red)">${secret}</div>`,
  useFromAbove: `<svg width="600" height="100" style="position:absolute;top:-200px"><text id="copied" x="5" y="40" fill="red">${pictureSecret}</text></svg><svg width="600" height="100"><use href="#copied"/></svg>`,
  useOfSymbol: `<svg width="600" height="100"><symbol id="copied"><text x="5" y="40" fill="red">${pictureSecret}</text></symbol><use href="#copied"/></svg>`,
  useOfHidden: `<svg style="display:none"><symbol id="copied"><text x="5" y="40" fill="red">${pictureSecret}</text></symbol></svg><svg width="600" height="100"><use href="#copied"/><text y="90">words</text></svg>`,
  useOfName: `<svg width="600" height="100"><defs><a id="copied" href="/next"><text y="40" fill="red"><tspan x="5">4f9a2b</tspan><tspan>7c1e8d</tspan></text></a></defs><use href="#copied"/></svg>`,
  patternOfText: `<svg width="600" height="100"><defs><pattern id="drawn" width="600" height="60" patternUnits="userSpaceOnUse"><text id="copied" x="5" y="40" fill="red">${pictureSecret}</text></pattern></defs></svg><svg width="600" height="100"><rect width="600" height="60" fill="url(#drawn)"/><text y="90">words</text></svg>`,
  clipOfText: `<svg width="600" height="100"><defs><clipPath id="drawn"><text id="copied" x="5" y="40" fill="red">${pictureSecret}</text></clipPath></defs></svg><svg width="600" height="100"><rect width="600" height="60" fill="red" clip-path="url(#drawn)"/><text y="90">words</text></svg>`,
  maskOfText: `<svg width="600" height="100"><defs><mask id="drawn"><text id="copied" x="5" y="40" fill="white">${pictureSecret}</text></mask></defs></svg><svg width="600" height="100"><rect width="600" height="60" fill="red" mask="url(#drawn)"/><text y="90">words</text></svg>`,
  markerOfText: `<svg width="600" height="100"><defs><marker id="drawn" markerWidth="600" markerHeight="60" markerUnits="userSpaceOnUse"><text id="copied" x="5" y="40" fill="red">${pictureSecret}</text></marker></defs></svg><svg width="600" height="100"><path d="M0 0H10" marker-start="url(#drawn)"/><text y="90">words</text></svg>`,
  useWithPrefix: `<svg width="600" height="100"><defs><text id="copied" x="5" y="40" fill="red">${pictureSecret}</text></defs></svg><svg id="copies" width="600" height="100"><text y="90">words</text></svg><script>{ const use = document.createElementNS("http://www.w3.org/2000/svg", "s:use"); use.setAttribute("href", "#copied"); document.querySelector("#copies").append(use) }</script>`,
  useOfTitled: `<svg style="display:none"><symbol id="copied"><text x="5" y="40" fill="red">${quarters.map((part) => `<tspan>${part}</tspan>`).join("<title>- -</title>")}</text></symbol></svg><svg width="600" height="100"><use href="#copied"/><text y="90">words</text></svg>`,
  useOfLink: `<svg width="600" height="100"><a id="copied" href="/next"><text x="5" y="40" fill="red">Bearer</text><text x="100" y="40" fill="red">correcthorse</text></a></svg><svg width="600" height="100"><use href="#copied"/><text y="90">words</text></svg>`,
  useOfDefinition: `<svg width="600" height="100"><defs><text id="copied" x="5" y="40" fill="red"><tspan>${half}</tspan><tspan>${rest}</tspan></text></defs><use href="#copied"/></svg>`,
  use: `<svg width="600" height="100"><text id="copied" x="5" y="40" fill="red">${pictureSecret}</text></svg><svg width="600" height="100"><use href="#copied"/><text y="90">words</text></svg>`,
};

const moving = `<style>::highlight(late) { text-shadow: 0 60px 0 red }</style><p id="value" class="r">${pictureSecret}</p><p id="other">words</p><p id="clock">10:00</p><div id="slide" style="position:absolute;left:10px;top:200px"><img src="${large}" alt="" width="60" height="40"></div><div id="late"></div><script>
const at = (id) => document.querySelector("#" + id);
const change = {
  nothing: () => {},
  ticks: () => (at("clock").textContent = "10:01"),
  shows: () => (at("other").textContent = "${pictureSecret}"),
  hides: () => (at("value").textContent = "words"),
  swaps: () => (at("value").textContent = "${pictureNewKey}"),
  shifts: () => (at("value").style.marginLeft = "40px"),
  arrives: () => at("late").append(at("slide").firstElementChild.cloneNode()),
  slides: (left) => (at("slide").style.left = left + "px"),
  scrolls: () => scrollTo(0, 40),
  highlights: () => {
    const range = new Range();
    range.selectNodeContents(at("value"));
    CSS.highlights.set("late", new Highlight(range));
  },
};
</script><div style="height:3000px"></div>`;

const settings = `<h1>Settings</h1><form><input type="hidden" name="csrf_token" value="${pictureSecret}"></form><p>Signed in with <b>${half}</b><b>${rest}</b></p><button><span>4f9a2b</span><span>7c1e8d</span></button><p><input type="password" value="Blue horse, 9 stairs" style="width:240px"></p><p>words</p><img id="photo" src="${large}" alt="" width="60" height="40" style="position:absolute;left:10px;top:320px">`;

const deep = `<div style="height:30000px"></div><p style="margin-left:100px">${secret}</p><div style="height:3000px"></div>`;

const scrolled = `<div style="height:300px"></div><p style="margin-left:100px">${secret}</p><div style="width:3000px;height:3000px"></div>`;

const page = (body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Picture</title><style>body { font: 20px sans-serif; margin: 8px; color: aqua } svg { fill: aqua } .r { color: red } .kept { color: blue } input, textarea, select, button { font-size: 20px; color: inherit } #control { position: fixed; right: 4px; bottom: 4px; width: 60px; height: 30px; background: #00aa00 }</style></head><body>${body}<div id="control"></div></body></html>`;

export const pictureBodies = { text, field, picture, kept, refused };

const bodies: Readonly<Record<string, string>> = { ...text, ...field, ...picture, ...kept, ...refused, deep, moving, scrolled, settings };

export const picturePage = (name: string, secondOrigin: string) => {
  const body = Object.hasOwn(bodies, name) ? bodies[name] : undefined;
  return body === undefined ? undefined : page(body.replaceAll("SECOND_ORIGIN", secondOrigin));
};
