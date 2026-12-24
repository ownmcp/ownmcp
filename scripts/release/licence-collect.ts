import { existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import path from "node:path";
import { type Target, targets } from "../../apps/engine/src/version.ts";
import { channelOf } from "../rust-toolchain.ts";
import { pinned as nsis } from "./nsis.ts";
import { type Collection, type Crate, cratePart, crates, installCargoAbout, lines, npmPart, type Part, root, run, textsIn, tripleOf } from "./licence-parts.ts";

const directory = path.join(import.meta.dir, "licences");

const [work, ...wanted] = process.argv.slice(2);
if (work === undefined) throw new Error("Usage: bun scripts/release/licence-collect.ts <work directory> [bun] [rust] [others] [crates]");
mkdirSync(work, { recursive: true });
const tool = await installCargoAbout(path.resolve(work));

const toolchain = channelOf(await Bun.file(path.join(root, "apps", "desktop", "rust-toolchain.toml")).text()) ?? "";

const cargoEnvironment = { RUSTUP_TOOLCHAIN: toolchain };

const licenceName = /(?:^|\/)(?:licen[cs]es?|copying|copyright|notice|unlicense|patents)(?:[-._][^/]*)?$/iu;

type Repository = { readonly directory: string; readonly commit: string; readonly files: readonly string[]; readonly text: (file: string) => Promise<string> };

const opened = new Map<string, Promise<Repository>>();

const open = async (repo: string, ref: string): Promise<Repository> => {
  const target = path.resolve(work, "git", `${repo}-${ref}`.replaceAll("/", "_"));
  if (!existsSync(path.join(target, ".git", "FETCH_HEAD"))) {
    mkdirSync(target, { recursive: true });
    await run(["git", "init", "-q"], target);
    await run(["git", "remote", "add", "origin", `https://github.com/${repo}`], target);
    await run(["git", "fetch", "-q", "--depth", "1", "--filter=blob:none", "origin", ref], target);
  }
  const listing = await run(["git", "ls-tree", "-r", "FETCH_HEAD"], target);
  return {
    directory: target,
    commit: (await run(["git", "rev-parse", "FETCH_HEAD^{commit}"], target)).trim(),
    files: listing.split("\n").flatMap((line) => (line.startsWith("100") ? [line.slice(line.indexOf("\t") + 1)] : [])),
    text: async (file) => lines(await run(["git", "show", `FETCH_HEAD:${file}`], target)),
  };
};

const repository = (repo: string, ref: string) => {
  const key = `${repo}@${ref}`;
  const found = opened.get(key) ?? open(repo, ref);
  opened.set(key, found);
  return found;
};

const steersCargo = ["!.cargo", "!rust-toolchain", "!rust-toolchain.toml"];

const checkedOut = async (repo: string, ref: string, patterns: readonly string[]) => {
  const { directory: target } = await repository(repo, ref);
  await run(["git", "sparse-checkout", "set", "--no-cone", ...patterns, ...steersCargo], target);
  await run(["git", "checkout", "-q", "FETCH_HEAD"], target);
  const left = [...new Bun.Glob("**/*").scanSync({ cwd: target, dot: true, onlyFiles: false })].filter((file) => /(?:^|[\\/])(?:\.cargo|rust-toolchain(?:\.toml)?)$/iu.test(file));
  if (left.length > 0) throw new Error(`${target} holds ${left.join(", ")}, which would steer cargo.`);
  return target;
};

type Upstream = {
  readonly name: string;
  readonly repo: string;
  readonly ref: string;
  readonly licence: string;
  readonly version?: string;
  readonly only?: readonly Target[];
  readonly files?: (file: string) => boolean;
  readonly header?: string;
};

const atRoot = (file: string) => !file.includes("/") && licenceName.test(file) && !file.endsWith(".spdx");

const upstream = async ({ name, repo, ref, licence, version, only, files = atRoot, header }: Upstream): Promise<Part> => {
  const found = await repository(repo, ref);
  const texts = await Promise.all(found.files.filter(files).map(found.text));
  const comment = header === undefined ? undefined : /^\/\*[\s\S]*?\*\//u.exec(await found.text(header))?.[0];
  const all = [...new Set([...texts, ...(comment === undefined ? [] : [comment])])];
  if (all.length === 0) throw new Error(`${repo} holds no licence text at ${ref}.`);
  return { name, version: version ?? found.commit, licence, source: `https://github.com/${repo}/tree/${found.commit}`, texts: all, ...(only === undefined ? {} : { only }) };
};

const textsCameLater = new Set(["chipsenkbeil/typed-path", "madsmtm/objc2"]);

const repositories: Readonly<Record<string, { readonly repo: string; readonly ref?: string; readonly files?: (file: string) => boolean }>> = {
  "libappindicator-sys": { repo: "tauri-apps/libappindicator-rs", ref: "HEAD" },
  selectors: { repo: "servo/servo", ref: "HEAD", files: (file) => file === "LICENSE" },
};

const repositoryTexts = async (crate: Crate) => {
  const known = repositories[crate.name];
  const record = path.join(crate.directory, ".cargo_vcs_info.json");
  const packed: { readonly git?: { readonly sha1?: string }; readonly path_in_vcs?: string } = existsSync(record) ? JSON.parse(readFileSync(record, "utf8")) : {};
  const repo = known?.repo ?? /^https:\/\/github\.com\/([^/]+\/[^/.]+)/u.exec(crate.repository ?? "")?.[1];
  const ref = known?.ref ?? (repo !== undefined && textsCameLater.has(repo) ? "HEAD" : packed.git?.sha1);
  if (repo === undefined || ref === undefined) throw new Error(`${crate.name} ${crate.version} ships no licence text and names no commit of its repository.`);
  const found = await repository(repo, ref);
  const beside = packed.path_in_vcs === undefined ? [] : found.files.filter((file) => path.posix.dirname(file) === packed.path_in_vcs && licenceName.test(file));
  const chosen = known?.files === undefined ? (beside.length === 0 ? found.files.filter(atRoot) : beside) : found.files.filter(known.files);
  if (chosen.length === 0) throw new Error(`${crate.name} ${crate.version}: ${repo} holds no licence text at ${ref}.`);
  return Promise.all(chosen.map(found.text));
};

const crateParts = async (manifest: string, options: { readonly only?: readonly Target[]; readonly within?: string; readonly env?: Readonly<Record<string, string>>; readonly features?: string; readonly unlicensedMembers?: boolean; readonly accepted?: readonly string[] } = {}) => {
  const seen = new Map<string, { readonly crate: Crate; readonly on: Target[] }>();
  for (const target of options.only ?? targets) {
    for (const crate of await crates({ manifest, triple: tripleOf(target), work: path.resolve(work), tool, env: { ...cargoEnvironment, ...options.env }, unlicensedMembers: options.unlicensedMembers ?? false, accepted: options.accepted ?? [], ...(options.features === undefined ? {} : { features: options.features }) })) {
      const key = `${crate.name}@${crate.version}`;
      const known = seen.get(key);
      if (known === undefined) seen.set(key, { crate, on: [target] });
      else known.on.push(target);
    }
  }
  const published = [...seen.values()].filter(({ crate }) => crate.published);
  const missing = published.filter(({ crate }) => textsIn(crate.directory).length === 0).map(({ crate }) => crate);
  const found = new Map<Crate, readonly string[]>();
  for (const crate of missing) found.set(crate, await repositoryTexts(crate));
  const parts = published.map(({ crate, on }): Part => {
    const part = cratePart(crate, found.get(crate));
    return { ...part, ...(options.within === undefined ? {} : { within: options.within }), ...(on.length === targets.length ? {} : { only: on }) };
  });
  const members = [...seen.values()].filter(({ crate }) => !crate.published).flatMap(({ crate }) => crate.inner);
  return { parts, missing: missing.map((crate) => cratePart(crate, found.get(crate))), members: [...new Set(members)] };
};

const write = async (name: string, pins: Readonly<Record<string, string>>, parts: readonly Part[]) => {
  const texts = new Map<string, string>();
  const keyed = parts.map((part) => ({
    ...part,
    texts: part.texts.map((text) => {
      const digest = new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 16);
      texts.set(digest, text);
      return digest;
    }),
  }));
  const collection: Collection = { pins, parts: keyed, texts: Object.fromEntries([...texts].toSorted(([left], [right]) => (left < right ? -1 : 1))) };
  const file = path.join(directory, `${name}.json`);
  await Bun.write(file, `${JSON.stringify(collection, null, 1)}\n`);
  console.log(`${file}: ${parts.length} parts, ${texts.size} texts`);
};

const standardLibrary = async (repo: string, ref: string, version: string, within: string) => {
  const checkout = await checkedOut(repo, ref, ["/library/", "/LICENSE*", "/COPYRIGHT", "/LICENSES/"]);
  const terms = await upstream({
    name: "Rust standard library",
    repo,
    ref,
    version,
    licence: "(MIT OR Apache-2.0) AND Unicode-3.0 AND Apache-2.0 WITH LLVM-exception AND BSD-2-Clause",
    files: (file) => /^(?:LICENSE-(?:MIT|APACHE)|COPYRIGHT|LICENSES\/(?:Unicode-3\.0|LLVM-exception|BSD-2-Clause)\.txt)$/u.test(file) || (/^library\/(?:compiler-builtins|portable-simd|stdarch|backtrace)\//u.test(file) && licenceName.test(file)),
  });
  const { parts } = await crateParts(path.join(checkout, "library", "std", "Cargo.toml"), { within, features: "backtrace", unlicensedMembers: true, env: { RUSTC_BOOTSTRAP: "1" } });
  return [terms, ...parts];
};

const linked: Readonly<Record<string, Pick<Upstream, "name" | "licence"> & Partial<Upstream>>> = {
  boringssl: { name: "BoringSSL", licence: "Apache-2.0 AND ISC AND OpenSSL AND BSD-3-Clause AND MIT" },
  brotli: { name: "Brotli", licence: "MIT" },
  cares: { name: "c-ares", licence: "MIT" },
  hdrhistogram: { name: "HdrHistogram_c", licence: "CC0-1.0 OR BSD-2-Clause" },
  highway: { name: "Highway", licence: "Apache-2.0 OR BSD-3-Clause" },
  libarchive: { name: "libarchive", licence: "BSD-2-Clause AND BSD-3-Clause AND LicenseRef-Public-Domain" },
  libdeflate: { name: "libdeflate", licence: "MIT" },
  "libjpeg-turbo": { name: "libjpeg-turbo", licence: "IJG AND BSD-3-Clause AND Zlib", files: (file) => atRoot(file) || file === "README.ijg" },
  libspng: { name: "libspng", licence: "BSD-2-Clause" },
  libuv: { name: "libuv", licence: "MIT AND BSD-2-Clause AND BSD-3-Clause AND ISC", only: ["windows-x86_64"] },
  libwebp: { name: "libwebp", licence: "BSD-3-Clause" },
  lolhtml: { name: "lol-html", licence: "BSD-3-Clause" },
  lshpack: { name: "ls-hpack", licence: "MIT AND BSD-2-Clause", header: "deps/xxhash/xxhash.h" },
  lsqpack: { name: "ls-qpack", licence: "MIT" },
  lsquic: { name: "lsquic", licence: "MIT AND BSD-3-Clause" },
  mimalloc: { name: "mimalloc", licence: "MIT" },
  picohttpparser: { name: "picohttpparser", licence: "MIT OR Artistic-1.0-Perl", header: "picohttpparser.c" },
  "rust-argon2": { name: "rust-argon2", licence: "MIT OR Apache-2.0" },
  tinycc: { name: "TinyCC", licence: "LGPL-2.1-or-later" },
  zlib: { name: "zlib-ng", licence: "Zlib" },
  zstd: { name: "Zstandard", licence: "BSD-3-Clause OR GPL-2.0-only" },
};

const runtimeOfTinycc = async (bun: Repository, own: string): Promise<Part> => {
  const file = "src/runtime/ffi/libtcc1.c";
  const notice = /^\/\*[\s\S]*?\*\//u.exec(await bun.text(file))?.[0] ?? "";
  if (!notice.includes("gives you unlimited permission to link")) throw new Error(`${file} of Bun ${Bun.version} has another notice.`);
  const { text } = await repository("facebook/zstd", "f8745da6ff1ad1e7bab384bd1f9d742439278e99");
  return { name: "libtcc1.c of TinyCC", version: Bun.version, licence: "GPL-2.0-or-later WITH GCC-exception-2.0", source: `${own}/${file}`, texts: [lines(notice), await text("COPYING")] };
};

const publicDomain = "The author disclaims copyright to this source code. In place of\na legal notice, here is a blessing:\n\n   May you do good and not evil.\n   May you find forgiveness for yourself and forgive others.\n   May you share freely, never taking more than you give.";

const headers = (text: string) => text.match(/\/\*[\s\S]*?\*\/|(?:^\/\/.*\n)+/gmu)?.filter((comment) => comment.includes("Permission is hereby granted")) ?? [];

const collectBun = async () => {
  const commit = Bun.revision;
  const found = await repository("oven-sh/bun", commit);
  const pins: Record<string, string> = { bun: Bun.version, commit: found.commit };
  const inBun = (part: Part): Part => ({ within: "Bun", ...part });
  const parts: Part[] = [];
  const own = `https://github.com/oven-sh/bun/tree/${found.commit}`;
  const index = await found.text("scripts/build/deps/index.ts");
  for (const [, dependency = ""] of index.matchAll(/from "\.\/([^"]+)\.ts"/gu)) {
    const source = await found.text(`scripts/build/deps/${dependency}.ts`);
    if (dependency === "sqlite") {
      parts.push({ name: "SQLite", version: process.versions.sqlite ?? "", licence: "blessing", source: `${own}/src/jsc/bindings/sqlite`, texts: [publicDomain], only: ["linux-x86_64", "windows-x86_64"] });
      continue;
    }
    if (dependency === "nodejs-headers") {
      const version = /NODEJS_VERSION = "([^"]+)"/u.exec(source)?.[1] ?? "";
      parts.push(await upstream({ name: "Node.js", repo: "nodejs/node", ref: `refs/tags/v${version}`, version, licence: "MIT", files: (file) => file === "LICENSE" }));
      continue;
    }
    if (dependency === "webkit") {
      const version = /WEBKIT_VERSION = "([0-9a-f]{40})"/u.exec(source)?.[1] ?? "";
      pins.webkit = version;
      parts.push(
        await upstream({
          name: "JavaScriptCore, WTF and bmalloc of WebKit",
          repo: "oven-sh/WebKit",
          ref: version,
          licence: "LGPL-2.0-or-later AND LGPL-2.1-or-later AND BSD-2-Clause AND BSD-3-Clause AND MIT AND Apache-2.0 AND Apache-2.0 WITH LLVM-exception AND Unicode-3.0",
          files: (file) => /^Source\/WebCore\/LICENSE-(?:APPLE|LGPL-2\.1)$/u.test(file) || (/^Source\/(?:JavaScriptCore|WTF|bmalloc)\//u.test(file) && licenceName.test(file)),
        }),
      );
      continue;
    }
    const known = linked[dependency];
    const repo = /repo: "([^"]+)"/u.exec(source)?.[1];
    const ref = /_COMMIT = "([0-9a-f]{40})"/u.exec(source)?.[1];
    if (known === undefined || repo === undefined || ref === undefined) throw new Error(`scripts/build/deps/${dependency}.ts of Bun ${Bun.version} names a library that this file does not know.`);
    parts.push(await upstream({ repo, ref, ...known }));
    if (dependency !== "tinycc") continue;
    pins.tinycc = ref;
    parts.push(await runtimeOfTinycc(found, own));
  }
  const icu = process.versions.icu ?? "";
  parts.push(await upstream({ name: "ICU", repo: "unicode-org/icu", ref: `refs/tags/release-${icu}`, version: icu, licence: "Unicode-3.0 AND BSD-3-Clause AND BSD-2-Clause", only: ["linux-x86_64", "windows-x86_64"] }));
  const ported = /^test\/cli\/(?:lint\/conformance\/licenses\/[^/]+\.txt|(?:check|format)\/[^/]+\/(?:LICENSE|NOTICE\.txt))$/u;
  const inTree = [
    { name: "Bun", licence: "MIT", files: ["LICENSE.md"], extra: [lines((await Bun.file(path.join(root, "scripts", "fixtures", "licences", "MIT.txt")).text()).replace(/^Copyright \(c\) <year>.*\n\n/mu, ""))] },
    { name: "uSockets", licence: "Apache-2.0", files: ["packages/bun-usockets/LICENSE"], extra: [] },
    { name: "uWebSockets", licence: "Apache-2.0 AND MIT", files: ["packages/bun-uws/LICENSE"], extra: headers(await found.text("packages/bun-uws/src/MoveOnlyFunction.h")) },
    { name: "zig-clap", licence: "MIT OR Unlicense", files: ["src/clap/LICENSE"], extra: [] },
    { name: "Code that bun check, bun lint and bun fmt take from others", licence: "MIT AND Apache-2.0 AND ISC AND BSD-2-Clause AND BSD-3-Clause", files: found.files.filter((file) => ported.test(file)), extra: [] },
  ];
  for (const { name, licence, files, extra } of inTree) parts.push({ name, version: Bun.version, licence, source: own, texts: [...new Set([...(await Promise.all(files.map(found.text))), ...extra])] });
  const credits: readonly Upstream[] = [
    { name: "esbuild", repo: "evanw/esbuild", ref: "HEAD", licence: "MIT" },
    { name: "uucode", repo: "jacobsandlund/uucode", ref: "HEAD", licence: "MIT" },
    { name: "libbase64", repo: "aklomp/base64", ref: "HEAD", licence: "BSD-2-Clause" },
    { name: "simdutf", repo: "simdutf/simdutf", ref: "HEAD", licence: "Apache-2.0 OR MIT" },
    { name: "libc++abi", repo: "llvm/llvm-project", ref: "refs/tags/llvmorg-19.1.0", version: "19.1.0", licence: "Apache-2.0 WITH LLVM-exception", files: (file) => file === "libcxxabi/LICENSE.TXT" },
    { name: "TigerBeetle", repo: "tigerbeetle/tigerbeetle", ref: "532c8b70b9142c17e07737ab6d3da68d7500cbca", licence: "Apache-2.0", only: ["windows-x86_64"] },
  ];
  for (const credit of credits) parts.push(await upstream(credit));
  const checkout = await checkedOut("oven-sh/bun", commit, ["/Cargo.*", "/src/", "/packages/", "/vendor/"]);
  for (const vendored of ["lolhtml", "rust-argon2"]) {
    const source = await found.text(`scripts/build/deps/${vendored}.ts`);
    const from = await checkedOut(/repo: "([^"]+)"/u.exec(source)?.[1] ?? "", /_COMMIT = "([0-9a-f]{40})"/u.exec(source)?.[1] ?? "", ["/*"]);
    const link = path.join(checkout, "vendor", vendored);
    mkdirSync(path.dirname(link), { recursive: true });
    if (!existsSync(link)) symlinkSync(from, link);
  }
  const env = { RUSTC_BOOTSTRAP: "1" };
  const runtime = await crateParts(path.join(checkout, "src", "runtime", "Cargo.toml"), { env, unlicensedMembers: true, accepted: ["OpenSSL-standalone"] });
  parts.push(...runtime.parts, { name: "Files with a licence of their own", version: Bun.version, licence: "BSD-2-Clause AND BSD-3-Clause AND MIT AND OpenSSL", source: `${own}/src`, texts: runtime.members });
  const nightly = /channel = "nightly-([0-9-]+)"/u.exec(await found.text("rust-toolchain.toml"))?.[1] ?? "";
  const released = await (await fetch(`https://static.rust-lang.org/dist/${nightly}/channel-rust-nightly.toml`)).text();
  const std = /\[pkg\.rust-std\]\nversion = "([^"]+)"\ngit_commit_hash = "([0-9a-f]{40})"/u.exec(released);
  if (std === null) throw new Error(`The Rust of ${nightly} names no commit of its standard library.`);
  parts.push(...(await standardLibrary("rust-lang/rust", std[2] ?? "", std[1]?.split(" ")[0] ?? "", "the Rust standard library of Bun")));
  const fallbacks = path.join(checkout, "src", "node-fallbacks");
  await run([process.execPath, "install", "--frozen-lockfile", "--ignore-scripts", "--linker=hoisted"], fallbacks);
  const manifests = [...new Bun.Glob("node_modules/**/package.json").scanSync({ cwd: fallbacks })].filter((file) => /node_modules\/(?:@[^/]+\/)?[^/]+\/package\.json$/u.test(file)).toSorted();
  for (const manifest of manifests) {
    const from = path.dirname(path.join(fallbacks, manifest));
    const part = npmPart(from);
    const readme = [...new Bun.Glob("[Rr][Ee][Aa][Dd][Mm][Ee]*").scanSync({ cwd: from })][0];
    const section = readme === undefined ? undefined : /^#+\s*licen[cs]e[\s\S]*/imu.exec(readFileSync(path.join(from, readme), "utf8"))?.[0];
    const texts = part.texts.length === 0 && section !== undefined ? [lines(section)] : part.texts;
    if (texts.length === 0) throw new Error(`${part.name} ${part.version} ships no licence text.`);
    parts.push({ ...part, texts });
  }
  await write("bun", pins, parts.map((part) => (part.name === "Bun" ? part : inBun(part))));
};

const collectRust = async () => {
  const channel = toolchain;
  await write("rust", { rust: channel }, await standardLibrary("rust-lang/rust", `refs/tags/${channel}`, channel, "the Rust standard library"));
};

const collectOthers = async () => {
  const icu: { readonly icu: { readonly version: string } } = await Bun.file(path.join(root, "packages", "icu", "source-manifest.json")).json();
  const lock = await Bun.file(path.join(root, "bun.lock")).text();
  const cli = /"@tauri-apps\/cli@([^"]+)"/u.exec(lock)?.[1] ?? "";
  const bundler = await repository("tauri-apps/tauri", `refs/tags/tauri-cli-v${cli}`);
  const utils = /nsis_tauri_utils-v([0-9.]+)\//u.exec(await bundler.text("crates/tauri-bundler/src/bundle/windows/nsis/mod.rs"))?.[1] ?? "";
  const plugin = /gst-plugin-tauri-v([0-9.]+[0-9])/u.exec(await bundler.text("crates/tauri-bundler/src/bundle/linux/gst_plugin.rs"))?.[1] ?? "";
  const cargo = await Bun.file(path.join(root, "apps", "desktop", "Cargo.lock")).text();
  const webview = /name = "webview2-com-sys"\nversion = "([^"]+)"/u.exec(cargo)?.[1] ?? "";
  const loader = "1.0.3800.47";
  const archive = path.resolve(work, `webview2-${loader}`);
  if (!existsSync(archive)) {
    await Bun.write(`${archive}.zip`, await fetch(`https://www.nuget.org/api/v2/package/Microsoft.Web.WebView2/${loader}`));
    await run(["unzip", "-q", `${archive}.zip`, "LICENSE.txt", "NOTICE.txt", "-d", archive], work);
  }
  const linux = ["linux-x86_64"] as const;
  const windows = ["windows-x86_64"] as const;
  const pluginCheckout = await checkedOut("tauri-apps/tauri-gstreamer-plugin", `refs/tags/gst-plugin-tauri-v${plugin}`, ["/*"]);
  const utilsCheckout = await checkedOut("tauri-apps/nsis-tauri-utils", `refs/tags/nsis_tauri_utils-v${utils}`, ["/*"]);
  await run(["cargo", "update", "--workspace"], pluginCheckout, cargoEnvironment);
  await run(["cargo", "generate-lockfile"], utilsCheckout, cargoEnvironment);
  const utilsManifest = [...new Bun.Glob("**/Cargo.toml").scanSync({ cwd: utilsCheckout })].find((file) => readFileSync(path.join(utilsCheckout, file), "utf8").includes('name = "nsis-tauri-utils"')) ?? "Cargo.toml";
  await write("others", { icu: icu.icu.version, nsis: nsis.version, tauri: cli, webview }, [
    await upstream({ name: "ICU", repo: "unicode-org/icu", ref: `refs/tags/release-${icu.icu.version}`, version: icu.icu.version, licence: "Unicode-3.0 AND BSD-3-Clause AND BSD-2-Clause" }),
    await upstream({ name: "Lucide", repo: "lucide-icons/lucide", ref: "HEAD", licence: "ISC AND MIT" }),
    await upstream({ name: "Simple Icons", repo: "simple-icons/simple-icons", ref: "refs/tags/16.40.0", version: "16.40.0", licence: "CC0-1.0" }),
    await upstream({ name: "Remix Icon", repo: "Remix-Design/RemixIcon", ref: "refs/tags/v4.8.0", version: "4.8.0", licence: "Apache-2.0", files: (file) => file === "License" }),
    await upstream({ name: "Boxicons Brands", repo: "box-icons/boxicons-core", ref: "HEAD", version: "1.0.5", licence: "MIT" }),
    await upstream({ name: "Tauri bundler", repo: "tauri-apps/tauri", ref: `refs/tags/tauri-cli-v${cli}`, version: cli, licence: "MIT OR Apache-2.0", only: windows }),
    await upstream({ name: "NSIS", repo: "NSIS-Dev/nsis", ref: `refs/tags/${nsis.version.replace(".", "")}`, version: nsis.version, licence: "Zlib AND bzip2-1.0.6 AND CPL-1.0", only: windows }),
    await upstream({ name: "nsis-tauri-utils", repo: "tauri-apps/nsis-tauri-utils", ref: `refs/tags/nsis_tauri_utils-v${utils}`, version: utils, licence: "MIT OR Apache-2.0", only: windows }),
    ...(await crateParts(path.join(utilsCheckout, utilsManifest), { only: windows, within: "nsis-tauri-utils" })).parts,
    { name: "WebView2 loader", version: loader, licence: "BSD-3-Clause", source: `https://www.nuget.org/packages/Microsoft.Web.WebView2/${loader}`, texts: textsIn(archive), only: windows },
    await upstream({ name: "gst-plugin-tauri", repo: "tauri-apps/tauri-gstreamer-plugin", ref: `refs/tags/gst-plugin-tauri-v${plugin}`, version: plugin, licence: "MIT OR Apache-2.0", only: linux }),
    ...(await crateParts(path.join(pluginCheckout, "Cargo.toml"), { only: linux, within: "gst-plugin-tauri" })).parts,
  ]);
};

const collectCrates = async () => {
  const { missing } = await crateParts(path.join(root, "apps", "desktop", "src-tauri", "Cargo.toml"), { features: "custom-protocol" });
  await write("crates", {}, missing);
};

const collections: Readonly<Record<string, () => Promise<void>>> = { bun: collectBun, rust: collectRust, others: collectOthers, crates: collectCrates };

for (const [name, collect] of Object.entries(collections)) if (wanted.length === 0 || wanted.includes(name)) await collect();
