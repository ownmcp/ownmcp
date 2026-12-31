export const pictureSecret = ["q7Rk", "2mXw", "9TbL", "4vNe"].join("");

export const pictureNewKey = ["9f86d081", "884c7d65", "9a2feaa0", "c55ad015"].join("");

const [half, rest] = [pictureSecret.slice(0, 8), pictureSecret.slice(8)];

const quarters = [pictureSecret.slice(0, 4), pictureSecret.slice(4, 8), pictureSecret.slice(8, 12), pictureSecret.slice(12)];

const parts = quarters.map((part) => `<span>${part}</span>`);

const secret = `<b class="r">${pictureSecret}</b>`;

const copying = `<button aria-label="Password: correcthorse. Press Enter to copy" style="color:aqua">Copy</button>`;

const manyLines = `<div id="many"></div><script>document.querySelector("#many").innerHTML = "<p>words</p>".repeat(2000)</script>`;

const atTheEnd = `<script>scrollTo(0, document.body.scrollHeight)</script>`;

const farAbove = (style: string) => `<div class="far" aria-hidden="true" style="position:absolute;top:-500px;left:40px;color:aqua;${style}">correcthorse</div><div style="height:300px"></div>`;

const drawing = (width: number, height: number, colour = "red") =>
  `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="${colour}"/></svg>`)}`;

const large = drawing(300, 50);

const small = drawing(24, 24, "blue");

const squares = "M0 0h9v9h-9zM12 0h5v5h-5zM20 4h5v9h-5zM0 14h7v3h-7zM10 12h6v6h-6zM18 18h7v7h-7zM3 20h9v5h-9z";

const words = (count: number) => "word ".repeat(count);

const label = (x: number, y: number, size: number, more = "") => `<text x="${x}" y="${y}" font-size="${size}" fill="red" ${more}>${pictureSecret}</text>`;

const text = {
  labelInRow: `<table><tr><th>Name<th>Key<th></tr><tr><td>Production<td class="r">${pictureNewKey}<td><button aria-label="Copy key ${pictureNewKey}"><svg width="16" height="16"></svg></button></tr></table>`,
  labelDrawnByContent: `<style>.q::after { content: attr(aria-label) }</style><button class="q" style="color:red" aria-label="${pictureNewKey}"></button>`,
  letters: `<p class="r">${[...pictureSecret].map((letter) => `<span>${letter}</span>`).join("")}</p>`,
  twoNodes: `<p class="r"><b>4f9a2b</b><i>7c1e8d</i></p>`,
  attributeBesideLabel: `<style>.q::before { content: attr(data-value) }</style><p class="r q" data-value="correcthorse"></p>${copying}`,
  firstLetterBesideLabel: `<style>p::first-letter { font-size: 40px }</style><p class="r" aria-hidden="true">correcthorse</p>${copying}`,
  closedBesideLabel: `<div id="host"></div><script>document.querySelector("#host").attachShadow({ mode: "closed" }).innerHTML = '<b style="color:red">correcthorse</b>'</script>${copying}`,
  hiddenBesideLabel: `<span aria-hidden="true" class="r">correcthorse</span> ${copying}`,
  inertBesideLabel: `<div inert class="r">correcthorse</div>${copying}`,
  behindDialogBesideLabel: `<p class="r">correcthorse</p>${copying}<dialog id="over" style="top:300px;color:aqua">words</dialog><script>document.querySelector("#over").showModal()</script>`,
  spokenBesideHidden: `<span aria-hidden="true" class="r">correcthorse</span><span style="position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap">Password: correcthorse</span>`,
  frameInNamedSection: `<section aria-label="Password: correcthorse. Press Enter to copy"><iframe srcdoc="<b style=color:red>correcthorse</b>"></iframe></section>`,
  nameFromAbove: `<button style="display:block;height:3000px;padding:0;color:aqua"><div style="height:1500px">Bearer</div><div class="r">correcthorse</div></button><script>scrollTo(0, 1900)</script>`,
  halfFarAbove: `<p class="r" style="position:absolute;top:-150px;width:min-content;line-height:160px"><span>4f9a2b</span><wbr><span>7c1e8d</span></p>`,
  endOfManyLines: `${manyLines}<p class="r">${pictureNewKey}</p>${atTheEnd}`,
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
  closedName: `<div id="host"></div><script>document.querySelector("#host").attachShadow({ mode: "closed" }).innerHTML = '<button style="color:aqua"><div>Bearer</div><div style="color:red">correcthorse</div></button>'</script>`,
  frameName: `<iframe srcdoc="<button style='color:red'><div>Bearer</div><div>correcthorse</div></button>"></iframe>`,
  nameBehindDialog: `<button><div>Bearer</div><div class="r">correcthorse</div></button><dialog id="open" style="top:300px;color:aqua">words</dialog><script>document.querySelector("#open").showModal()</script>`,
  fieldInLabel: `<label>Password: <input readonly class="r" value="correcthorse"></label>`,
  alternativeText: `<p><img class="r" alt="${pictureSecret}" src="/none.png"></p>`,
  editableName: `<div contenteditable><button><div>Bearer</div><div class="r">correcthorse</div></button></div>`,
  inertName: `<div inert><button><div>Bearer</div><div class="r">correcthorse</div></button></div>`,
  before: `<style>.q::before { content: attr(data-half) }</style><p class="r q" data-half="${half}">${rest}</p>`,
  columnsInOneText: `<div class="r" style="columns:4 200px;column-fill:auto;height:30px;width:1000px;overflow-wrap:anywhere">${pictureSecret.repeat(3)}</div>`,
  splitByLineBreak: `<p class="r" style="white-space:pre">${half}\n${rest}</p>`,
  splitInParagraph: `<p class="r"><span>4f9a2b</span><span>7c1e8d</span></p>`,
  svgCut: `<div style="margin-left:-300px"><svg width="700" height="250" viewBox="0 0 2800 1000">${label(700, 500, 130)}</svg></div>`,
  svgAxis: `<svg width="400" height="200" viewBox="0 0 800 400" style="overflow:visible;margin:40px">${label(810, 200, 40)}</svg>`,
  svgGroupScaled: `<svg width="400" height="200" style="overflow:visible;margin:40px"><g transform="scale(.25)">${label(1700, 400, 80)}</g></svg>`,
  svgTextLength: `<svg width="60" height="60" style="overflow:visible;margin:50px">${label(0, 20, 20, 'textLength="700" lengthAdjust="spacingAndGlyphs"')}</svg>`,
  svgZoomed: `<svg width="300" height="100" style="overflow:visible;zoom:.5;margin:60px">${label(320, 40, 30)}</svg>`,
  svgPartly: `<div id="scrolled" style="width:500px;overflow:auto"><svg width="1400" height="200" viewBox="0 0 2800 400">${label(500, 200, 60)}</svg></div><script>document.querySelector("#scrolled").scrollLeft = 430</script>`,
  svgStroke: `<svg width="60" height="60" style="overflow:visible;margin:80px">${label(80, 40, 40, 'stroke="red" stroke-width="30" stroke-linejoin="round"')}</svg>`,
  labelledHidden: `<div role="img" aria-labelledby="label named"></div><div aria-hidden="true"><p id="label">Password:</p><p id="named" class="r">correcthorse</p></div>`,
  labelNotDrawn: `<p id="label" hidden>Password:</p><button id="named" class="r" aria-labelledby="label named">correcthorse</button>`,
  alternativeName: `<button class="r"><img alt="Password:" src="${drawing(16, 16, "aqua")}" width="16" height="16"> correcthorse</button>`,
  titledName: `<button class="r"><abbr title="Password:"></abbr> correcthorse</button>`,
  contentName: `<style>.q::before { content: "*" / "Password:"; color: aqua }</style><button class="r q">correcthorse</button>`,
  chosenName: `<div role="heading" class="r">Password: <select class="r"><option>correcthorse<option>other</select></div>`,
  roleName: `<p role="doc-subtitle" class="r"><span style="display:block">Bearer</span><span style="display:block">correcthorse</span></p>`,
  svgText: `<svg width="600" height="120"><text x="30" y="70" font-size="40" fill="red" stroke="red" stroke-width="16">${pictureSecret}</text></svg>`,
  frame: `<iframe srcdoc="<b style='color:red'>${pictureSecret}</b>"></iframe>`,
  frameInFrame: `<iframe width="500" height="300" srcdoc="<iframe srcdoc=&quot;<b style='color:red'>${pictureSecret}</b>&quot;></iframe>"></iframe>`,
};

const typed = `class="r" value="Blue horse, 9 stairs"`;

const field = {
  unnamedField: `<input class="r" value="Blue horse, 9 stairs" name="topic">`,
  openInput: `<input class="r" value="${pictureSecret}" style="width:60px;overflow:visible">`,
  openArea: `<textarea class="r" style="width:60px;height:20px;overflow:visible">${pictureSecret}</textarea>`,
  openButton: `<input type="button" class="r" value="${pictureSecret}" style="width:60px;overflow:visible">`,
  openClosedSelect: `<select class="r" style="width:60px;overflow:visible"><option>${pictureSecret}</select>`,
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
  labelledPlaceholder: `<style>input::placeholder { color: red; opacity: 1 }</style><input aria-label="${pictureNewKey}" placeholder="${pictureNewKey}" size="70">`,
  labelledButton: `<input type="button" class="r" aria-label="${pictureNewKey}" value="${pictureNewKey}">`,
  labelledOption: `<select class="r"><option aria-label="${pictureNewKey}" label="${pictureNewKey}">x</select>`,
  inputButton: `<input type="button" class="r" value="${pictureSecret}">`,
  inputSubmit: `<input type="submit" class="r" value="${pictureSecret}">`,
  option: `<select class="r"><option>${pictureSecret}</select>`,
  optionLabel: `<select class="r"><option label="${pictureSecret}">x</select>`,
  groupLabel: `<select class="r" multiple size="4"><optgroup label="${pictureSecret}"><option>x</optgroup></select>`,
};

const labelled = {
  labelByContent: `<style>.q::after { content: "\ab  " attr(data-word) " \bb"; color: red }</style><button class="q" data-word="correcthorse" aria-label="Password: correcthorse">Copy</button>`,
  labelByContentAbove: `<style>.q::after { content: "\ab  " attr(data-word) " \bb"; color: red }</style><div class="q" data-word="correcthorse"><button aria-label="Password: correcthorse">Copy</button></div>`,
  labelByContentBelow: `<style>.q { --word: attr(data-word) } .q b::after { content: "\ab  " var(--word) " \bb"; color: red }</style><button class="q" data-word="correcthorse" aria-label="Password: correcthorse">Copy<b></b></button>`,
  labelAroundText: `<button class="r" aria-label="Password: correcthorse">«correcthorse»</button>`,
  labelOnButton: `<input type="button" class="r" aria-label="Password: correcthorse" value="Copy correcthorse">`,
  labelOnSelect: `<select class="r" aria-label="Password: correcthorse"><option>my correcthorse</select>`,
  labelAroundGroup: `<div role="button" aria-label="Password: correcthorse"><select class="r" multiple size="3"><optgroup label="my correcthorse"><option>one</optgroup></select></div>`,
  labelOverPlaceholder: `<style>input::placeholder { color: red; opacity: 1 }</style><input aria-label="Password: correcthorse" placeholder="my correcthorse">`,
  labelByClosedShadow: `<div id="host" role="button" aria-label="Password: correcthorse"></div><script>document.querySelector("#host").attachShadow({ mode: "closed" }).innerHTML = '<b style="color:red">«correcthorse»</b>'</script>`,
  labelByPartInClosedShadow: `<div id="host" role="button" aria-label="Password: correcthorse"></div><script>document.querySelector("#host").attachShadow({ mode: "closed" }).innerHTML = '<b style="color:red">«correct</b> <i style="color:red">horse</i>'</script>`,
  labelByMostOfItInClosedShadow: `<div id="host" role="button" aria-label="Password: correcthorse9battery"></div><script>document.querySelector("#host").attachShadow({ mode: "closed" }).innerHTML = '<b style="color:red">«correcthorse»</b>'</script>`,
  labelInOtherSigns: `<button class="r" aria-label="Password: correct-horse">correct–horse</button>`,
  labelOfTwoByContent: `<style>.q::after { content: attr(data-word); color: red }</style><button aria-label="Password: correcthorse, token: ${pictureSecret}">Copy</button><span class="q" data-word="${pictureSecret} correcthorse"></span>`,
  labelByClosedShadowBelow: `<style>#host { --word: attr(aria-label) }</style><h2><span id="host" aria-label="Password: correcthorse"></span></h2><script>document.querySelector("#host").attachShadow({ mode: "closed" }).innerHTML = "<style>b::after { content: var(--word); color: red }</style><b></b>"</script>`,
  labelByListMarker: `<ul style="margin-left:200px"><li role="button" tabindex="0" class="r" aria-label="Password: correcthorse" style="list-style-type:'«correcthorse» '"></ul>`,
  labelByFrame: `<section aria-label="Password: correcthorse"><iframe srcdoc="<b style='color:red'>«correcthorse»</b>"></iframe></section>`,
  labelByContentAroundSlot: `<div id="host"><button aria-label="Password: correcthorse">Copy</button></div><script>document.querySelector("#host").attachShadow({ mode: "open" }).innerHTML = '<style>p::after { content: "«correcthorse»"; color: red }</style><p><slot></slot></p>'</script>`,
  labelByContentBeside: `<style>.q::after { content: attr(data-word); color: red }</style><button aria-label="Password: correcthorse">Copy</button><span class="q" data-word="«correcthorse»"></span>`,
  labelByContentOfAnother: `<style>.q::after { content: attr(data-word); color: red }</style><div class="q" data-word="«correcthorse»"><span id="other" aria-label="Password: correcthorse"></span></div><button aria-labelledby="other">Copy</button>`,
  labelOnOption: `<select class="r" multiple size="3"><option aria-label="Password: correcthorse">my correcthorse</select>`,
};

const picture = {
  labelAsAlternative: `<img width="20" height="20" src="${small}" aria-label="Password: correcthorse" alt="Password: correcthorse">`,
  drawingOutside: `<svg width="60" height="60" style="overflow:visible"><path fill="red" d="M0 0h300v60h-300z"/></svg>`,
  iconOutside: `<svg width="20" height="20" style="overflow:visible"><path fill="red" d="M0 0h300v60h-300z"/></svg>`,
  drawingClippedFar: `<svg width="60" height="60" style="overflow:clip;overflow-clip-margin:300px"><path fill="red" d="M0 0h300v60h-300z"/></svg>`,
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
  closedDetails: `<details><summary style="list-style:none">More</summary><p>of these</p></details><p class="kept">words</p>`,
  endOfManyWords: `${manyLines}<p class="kept">words</p>${atTheEnd}`,
  endOfManyParts: `<div id="many"></div><script>document.querySelector("#many").innerHTML = "<i></i>".repeat(40000)</script><p class="kept">words</p>`,
  longText: `<p class="kept">${words(200)}</p>`,
  idsInLabel: `<p class="kept">words</p><button aria-label="Orders ${pictureNewKey}, ${pictureNewKey.toUpperCase()}, ${pictureNewKey}">x</button>`,
  hiddenLabel: `<p class="kept">words</p><span id="hint" hidden>Order ${pictureNewKey}</span><button aria-labelledby="hint">x</button>`,
  smallNamedImage: `<p class="kept">words</p><img width="20" height="20" src="${small}" alt="Avatar of user ${pictureNewKey}">`,
  ownLabel: `<button aria-label="Password: correcthorse">Copy</button><button title="Delete 8b1f0c52-6f0e-4b9d-9f0a-2f4c7d1e9a10"></button><p class="kept">words</p>`,
  ownLabelAroundWord: `<a aria-label="Open request 8b1f0c52-6f0e-4b9d-9f0a-2f4c7d1e9a10" href="/next">Open</a><p class="kept">words</p>`,
  ownLabelBesideIcon: `<style>.q::before { content: "\\2715" }</style><button class="q" aria-label="Password: correcthorse"></button><p class="kept">words</p>`,
  openIcon: `<svg width="24" height="24" viewBox="0 0 512 512" style="overflow:visible"><path fill="blue" d="M0 0h512v512h-512z"/></svg>`,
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
  smallMarker: `<ul class="kept" style="list-style-image:url('${small}')"><li>one<li>two</ul>`,
  selectionColour: `<style>::selection { background: lightyellow }</style><p class="r">${pictureSecret}</p><p class="kept">words</p><script>getSelection().selectAllChildren(document.body)</script>`,
  skippedText: `<p class="kept">words</p><section class="skipped" style="content-visibility:hidden;height:60px"><p>${pictureSecret}</p></section><div style="height:3000px"></div><section class="skipped" style="content-visibility:auto;contain-intrinsic-size:auto 500px"><p>${pictureSecret}</p></section><script>requestAnimationFrame(() => setTimeout(() => { for (const skipped of document.querySelectorAll(".skipped p")) getComputedStyle(skipped, "::first-line").textShadow }))</script>`,
  highlightColour: `<style>::highlight(a\\.b) { background: lightyellow }</style><p class="r">${pictureSecret}</p><p class="kept" id="chosen">words</p>${highlighted("a.b")}`,
  checkbox: `<div style="filter:grayscale(0)"><input type="checkbox" value="${pictureSecret}"></div><p class="kept">words</p>`,
};

const drawings = {
  sparkline: `<p class="kept">words</p><svg width="120" height="30" style="overflow:visible"><polyline fill="none" stroke="blue" stroke-width="2" points="0,30 40,5 80,20 120,0"/><circle cx="120" r="4" fill="blue"/></svg>`,
  sparklineFarBelow: `<p class="kept">words</p><div style="height:3000px"></div><svg width="120" height="30" style="overflow:visible"><circle cx="120" r="4" fill="blue"/></svg>`,
  sprite: `<p class="kept">words</p><svg width="0" height="0" style="position:absolute;overflow:visible"><defs><clipPath id="clip"><path d="M0 0h300v300h-300z"/></clipPath><mask id="mask"><rect width="300" height="300" fill="white"/></mask><symbol id="mark" viewBox="0 0 24 24"><path d="M0 0h24v24"/></symbol></defs></svg><svg width="20" height="20"><use href="#mark"/></svg>`,
  iconScaled: `<p class="kept">words</p><svg viewBox="0 0 512 512" style="overflow:visible;height:20px"><g transform="translate(256 256) scale(1.5)"><path fill="blue" d="M-250 0a250 250 0 1 1 500 0 250 250 0 1 1-500 0z"/></g></svg>`,
  iconClipped: `<svg width="20" height="20" style="overflow:visible"><defs><clipPath id="clip"><rect y="-20" width="200" height="80"/></clipPath></defs><path clip-path="url(#clip)" fill="aqua" d="M0 0h20v20h-20z"/></svg><b class="kept">words</b>`,
  hitArea: `<p class="kept" style="margin-bottom:60px">words</p><svg width="40" height="40" style="overflow:visible"><rect x="-20" y="-20" width="80" height="80" fill="none" pointer-events="all"/><circle cx="20" cy="20" r="15" fill="blue"/></svg>`,
  numberOfLabel: `<p class="kept">words</p><a aria-label="Order 8b1f0c52-6f0e-4b9d-9f0a-2f4c7d1e9a10" href="/next">#8b1f0c52</a>`,
  partOfLabel: `<p class="kept">words</p><button aria-label="Copy 8b1f0c52-6f0e-4b9d-9f0a-2f4c7d1e9a10">8b1f0c52...</button>`,
  stepBeforeLabel: `<p class="kept">words</p><style>.q::before { content: "4" }</style><p class="q"><button aria-label="Delete 8b1f0c52-6f0e-4b9d-9f0a-2f4c7d1e9a10">x</button></p>`,
  markOfWidth: `<style>body::before { content: "1"; display: none }</style><p class="kept">words</p><button aria-label="Delete 8b1f0c52-6f0e-4b9d-9f0a-2f4c7d1e9a10">x</button>`,
};

const calendar = `<div role="grid">${Array.from({ length: 5 }, (_, week) => `<div role="row">${Array.from({ length: 7 }, (_, day) => `<div role="gridcell" style="display:inline-block;width:100px"><span style="display:block">${week * 7 + day + 1}</span><span style="display:block">Team sync</span><span>9am</span></div>`).join("")}</div>`).join("")}</div>`;

const ordinary = {
  calendar,
  calendarInOneLine: calendar.replaceAll(' style="display:block"', ""),
  darkCalendar: `<style>html { filter: invert(.9) hue-rotate(180deg) }</style>${calendar}`,
  shadowCards: `<a href="/next" style="display:block;text-shadow:0 1px 1px #0003"><h3>Sony WH-1000XM5</h3><div>329 €</div><div>4.7 (2,311)</div></a>`,
  football: `<ul style="list-style:none">${["1|Bayern|34|82", "2|Leverkusen|34|79"].map((row) => `<li role="row">${row.split("|").map((cell) => `<span role="cell">${cell}</span>`).join("")}</li>`).join("")}</ul>`,
  spacedKey: `<button><span>4f9a2b</span> <span>7c1e8d</span></button>`,
};

const nested = (levels: number, count: number) =>
  `<div id="outer"></div><script>{ let inner = document.querySelector("#outer"); for (let level = 0; level < ${levels}; level += 1) { const next = document.createElement("div"); next.setAttribute("role", "button"); inner.append(next); inner = next } for (let index = 0; index < ${count}; index += 1) { const word = document.createElement("b"); word.textContent = "word" + (index % 1000) + " "; inner.append(word) } }</script>`;

const lines = (count: number) =>
  `<div id="lines"></div><script>for (let index = 0; index < ${count}; index += 1) { const line = document.createElement("p"); line.innerHTML = "line <b>" + index + "</b> of a <i>long</i> page"; document.querySelector("#lines").append(line) }</script>`;

const tightFont = `<style>@font-face { font-family: tight; src: local("DejaVu Sans"), local("Liberation Sans"), local("Arial"); ascent-override: 30%; descent-override: 0%; line-gap-override: 0% } .tight { font: 40px tight; margin: 60px 0 0 }</style>`;

const baseSelect = `<style>select, ::picker(select) { appearance: base-select }</style>`;

const refused = {
  farShadow: `${farAbove("text-shadow:0 700px red")}${copying}`,
  farReflection: `${farAbove("color:red;-webkit-box-reflect:below 600px")}${copying}`,
  farFirstLineShadow: `<style>.far::first-line { text-shadow: 0 700px red }</style>${farAbove("")}${copying}`,
  farShadowInRoot: `<div id="far" aria-hidden="true" style="position:absolute;top:-500px;left:40px;color:aqua"></div><div style="height:300px"></div><script>document.querySelector("#far").attachShadow({ mode: "open" }).innerHTML = "<style>:host::first-line { text-shadow: 0 700px red }</style>correcthorse"</script>${copying}`,
  farShadowOfSlot: `${farAbove("")}<script>document.querySelector(".far").attachShadow({ mode: "open" }).innerHTML = "<style>p::first-line { text-shadow: 0 700px red }</style><p><slot></slot></p>"</script>${copying}`,
  filterAroundInnerFrame: `<iframe style="filter:drop-shadow(0 200px red);height:120px" srcdoc="<iframe srcdoc='<b>words</b>'></iframe>"></iframe>`,
  filterAroundObject: `<object data="data:text/html,<b>words</b>" type="text/html" style="filter:drop-shadow(0 200px red);height:120px"></object>`,
  columnsFar: `<div style="columns:2;column-fill:auto;height:2000px"><div style="height:1960px"></div><div class="r" aria-hidden="true" style="white-space:pre;orphans:1;widows:1">${Array.from({ length: 12 }, () => "correcthorse").join("\n")}</div></div>${copying}`,
  columnsFarOnLongPage: `<div style="columns:2;column-fill:auto;height:2000px"><div style="height:1960px"></div><div class="r" aria-hidden="true" style="white-space:pre;orphans:1;widows:1">${Array.from({ length: 12 }, () => "correcthorse").join("\n")}</div></div>${copying}<div class="many"></div><script>document.querySelector(".many").innerHTML = Array.from({ length: 12000 }, (_, at) => "<p>line " + at + "</p>").join("")</script>`,
  iconName: `<a class="r" href="/next" style="text-decoration:none"><i role="img" aria-label="Password:" style="color:aqua">*</i> correcthorse</a>`,
  tightFont: `${tightFont}<p class="r tight">${pictureSecret}</p>`,
  tightFontBefore: `${tightFont}<style>.q::before { content: "${pictureSecret}"; font: 40px tight }</style><p class="r q" style="margin-top:60px"></p>`,
  tightFontInLine: `${tightFont}<style>div::first-line { font: 40px tight }</style><div class="r" style="margin-top:60px">${secret}</div>`,
  tightFontDrawn: `${tightFont}<svg width="60" height="20" style="overflow:visible;margin:60px"><text class="tight" fill="red">${pictureSecret}</text></svg>`,
  tightLetters: `<p class="r" style="font-size:40px;letter-spacing:-30px;padding-left:600px">${pictureSecret}</p>`,
  tightWords: `<button class="r" style="word-spacing:-100px;padding-left:200px">Bearer correcthorse</button>`,
  tightFontAroundSlot: `${tightFont}<div id="host">${secret}</div><script>document.querySelector("#host").attachShadow({ mode: "closed" }).innerHTML = "<style>p { margin-top: 60px } p::first-line { font: 40px tight }</style><p><slot></slot></p>"</script>`,
  emphasis: `<p class="r" style="text-emphasis:filled red;margin:30px">${pictureSecret}</p>`,
  columns: `<div style="columns:3;width:900px"><p>${words(70)}${secret} ${words(50)}</p></div>`,
  columnsScrolled: `<div id="scrolled" style="width:400px;overflow:auto"><div style="columns:3;width:1400px"><p>${words(120)}${secret} ${words(20)}</p></div></div><script>document.querySelector("#scrolled").scrollLeft = 900</script>`,
  columnsBefore: `<style>.q::before { content: "${pictureSecret}" }</style><div style="columns:3;width:900px"><p>${words(70)}<i class="r q"></i> ${words(50)}</p></div>`,
  imageClippedFar: `<img src="${large}" alt="" style="width:60px;height:30px;object-fit:none;overflow:clip;overflow-clip-margin:300px">`,
  selectClippedFar: `${baseSelect}<select class="r" style="max-width:120px;overflow:clip;overflow-clip-margin:300px"><option>${pictureSecret}</select>`,
  selectToStart: `${baseSelect}<p style="padding-left:300px"><select class="r" style="width:300px;text-indent:-150px"><option>${pictureSecret}</select></p>`,
  listToStart: `<p style="padding-left:300px"><select class="r" multiple size="3" style="overflow:visible;width:300px;text-indent:-150px"><option>${pictureSecret}</select></p>`,
  textAreaClippedFar: `<textarea class="r" style="width:60px;height:20px;overflow:clip;overflow-clip-margin:300px">${pictureSecret}</textarea>`,
  wideSelect: `${baseSelect}<select class="r" style="max-width:120px"><option>${pictureSecret}</select>`,
  lowSelect: `${baseSelect}<select class="r" style="height:20px;font-size:40px"><option>${pictureSecret}</select>`,
  openList: `<select class="r" multiple size="2" style="overflow:visible"><option>${pictureSecret}<option>${pictureSecret}<option>${pictureSecret}</select>`,
  tightSelect: `${tightFont}${baseSelect}<select class="r tight"><option>${pictureSecret}</select>`,
  tightNamedSelect: `${tightFont}${baseSelect}<select class="r tight" name="password"><option>Blue horse</select>`,
  imageBroken: `<img class="r" src="/none.png" alt="${pictureSecret}" style="display:block;width:60px;height:60px;overflow:visible">`,
  imageBrokenOnOpenPage: `<style>* { overflow: visible }</style><p style="display:flex;width:90px"><img class="r" src="/none.png" alt="${pictureSecret}" width="40" height="40"></p>`,
  imageStretched: `<img src="${large}" alt="" style="width:60px;height:30px;overflow:visible">`,
  drawingFiltered: `<svg width="60" height="60" style="overflow:visible"><filter id="far"><feOffset dx="100"/></filter><path filter="url(#far)" fill="red" d="M0 0h90v60h-90z"/></svg>`,
  drawingFilteredOnFilteredPage: `<style>html { filter: contrast(1) }</style><svg width="60" height="60" style="overflow:visible"><filter id="far"><feOffset dx="100"/></filter><g filter="url(#far)"><path fill="red" d="M0 0h90v60h-90z"/></g></svg>`,
  selectReversed: `${baseSelect}<label style="padding-left:200px">API key <select class="r" style="flex-direction:row-reverse;max-width:120px"><option>${pictureSecret}</select></label>`,
  imageCropped: `<img src="${large}" alt="" style="width:60px;height:30px;object-fit:cover;overflow:visible">`,
  imageMoved: `<img src="${large}" alt="" style="width:60px;height:30px;object-position:300px 0;overflow:visible">`,
  imagePart: `<img src="${large}" alt="" style="width:60px;height:30px;object-view-box:inset(10px 120px);overflow:visible">`,
  imageCroppedSmall: `<img src="${large}" alt="" style="width:20px;height:20px;object-fit:none;overflow:visible">`,
  canvasCropped: `<canvas id="drawn" width="300" height="60" style="width:60px;height:30px;object-fit:none;overflow:visible"></canvas><script>{ const within = document.querySelector("#drawn").getContext("2d"); within.fillStyle = "red"; within.fillRect(0, 0, 300, 60) }</script>`,
  borderOutside: `<div style="width:100px;height:30px;margin:60px;border:10px solid;border-image:url('${large}') 10 / 10px / 40px"></div>`,
  longNames: `<div id="names"></div><script>for (let index = 0; index < 40; index += 1) { const button = document.createElement("button"); button.textContent = index + " word".repeat(6000); document.querySelector("#names").append(button) }</script>`,
  detailsFilter: `<style>details::details-content { filter: drop-shadow(0 60px 0 red) }</style><details open><summary>words</summary>${secret}</details>`,
  detailsPicture: `<style>details::details-content { -webkit-box-reflect: below 20px }</style><details open style="width:300px"><summary>words</summary><img src="${large}" alt=""></details>`,
  detailsReflection: `<style>details::details-content { -webkit-box-reflect: below 20px }</style><details open style="width:300px"><summary>words</summary>${secret}</details>`,
  shadow: `<div style="text-shadow:0 60px 0 red">${secret}</div>`,
  stroke: `<div style="-webkit-text-stroke:3px red">${secret}</div>`,
  filter: `<div style="filter:drop-shadow(0 60px 0 red)"><p><span>${secret}</span></p></div>`,
  reflection: `<div style="-webkit-box-reflect:below 20px;width:300px">${secret}</div>`,
  filterInShadow: `<div id="host">${secret}</div><script>document.querySelector("#host").attachShadow({ mode: "open" }).innerHTML = '<div style="filter:drop-shadow(0 60px 0 red)"><slot></slot></div>'</script>`,
  filterAroundFrame: `<div style="filter:drop-shadow(0 180px 0 red)"><iframe style="border:0;height:60px" srcdoc="<b style='color:red'>${pictureSecret}</b>"></iframe></div>`,
  filterAroundFrameAbove: `<div style="position:absolute;top:-200px;filter:drop-shadow(0 260px 0 red)"><iframe style="border:0;height:60px" srcdoc="<b style='color:red'>${pictureSecret}</b>"></iframe></div>`,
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
  replaces: () => {
    const next = document.createElement("p");
    next.id = "other";
    next.textContent = "${pictureSecret}";
    at("other").replaceWith(next);
  },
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

const emphasisInLine = `<style>div::first-line { text-emphasis: filled red }</style><div class="r" style="margin:30px">${secret}</div>`;

const underlined = `<p style="width:max-content;margin:30px;text-decoration:underline red;text-underline-offset:9px">${pictureSecret}</p>`;

const scrolled = `<div style="height:300px"></div><p style="margin-left:100px">${secret}</p><div style="width:3000px;height:3000px"></div>`;

const page = (body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Picture</title><style>body { font: 20px sans-serif; margin: 8px; color: aqua } svg { fill: aqua } .r { color: red } .kept { color: blue } input, textarea, select, button { font-size: 20px; color: inherit } #control { position: fixed; right: 4px; bottom: 4px; width: 60px; height: 30px; background: #00aa00 }</style></head><body>${body}<div id="control"></div></body></html>`;

const listed = (options: string) => `<style>select, ::picker(select) { appearance: base-select } select { overflow: hidden } option, optgroup { color: red }</style><select aria-label="words"><button>pick</button>${options}</select>`;

const lists = {
  listOfLabel: listed(`<option value="1" label="${pictureSecret}">a<option>two`),
  listOfText: listed(`<option value="1">${pictureSecret}<option>two`),
  listOfGroup: listed(`<optgroup label="${pictureSecret}"><option>one</optgroup>`),
};

export const pictureBodies = { text, field: { ...field, ...labelled }, picture, kept: { ...kept, ...drawings }, ordinary, refused, lists };

const fading = `<style>::view-transition-group(*), ::view-transition-old(*), ::view-transition-new(*) { animation-duration: 20s }</style><p id="part" class="r">${pictureSecret}</p><div id="host"></div><script>
const part = document.querySelector("#part");
const root = document.querySelector("#host").attachShadow({ mode: "open" });
root.innerHTML = "<style>::view-transition-group(*), ::view-transition-old(*), ::view-transition-new(*) { animation-duration: 20s }</style><p style='color:red'>${pictureSecret}</p>";
const inRoot = root.querySelector("p");
const leave = () => [part, inRoot].forEach((one) => (one.textContent = "words"));
const fade = {
  page: () => document.startViewTransition(leave).ready,
  part: () => part.startViewTransition(leave).ready,
  partInRoot: () => inRoot.startViewTransition(leave).ready,
  elsewhere: async () => {
    const moved = document.startViewTransition(() => {});
    await moved.ready;
    await new Promise((drawn) => requestAnimationFrame(() => requestAnimationFrame(drawn)));
    moved.skipTransition();
    await moved.finished;
  },
  elsewhereWithoutFrames: () => {
    for (let handle = requestAnimationFrame(() => {}); handle > 0; handle -= 1) cancelAnimationFrame(handle);
    return fade.elsewhere();
  },
  waiting: () => new Promise((begun) => part.startViewTransition(() => (leave(), begun(), new Promise(() => {})))),
};
</script>`;

const bodies: Readonly<Record<string, string>> = { ...text, ...field, ...labelled, ...picture, ...kept, ...drawings, ...ordinary, ...refused, ...lists, deep, emphasisInLine, fading, large: nested(20, 2000) + lines(5000), moving, scrolled, settings, underlined };

export const picturePage = (name: string, secondOrigin: string) => {
  const body = Object.hasOwn(bodies, name) ? bodies[name] : undefined;
  return body === undefined ? undefined : page(body.replaceAll("SECOND_ORIGIN", secondOrigin));
};
