const office = "application/vnd.openxmlformats-officedocument";

const extensions: ReadonlyMap<string, string> = new Map([
  ["image/avif", "avif"],
  ["image/bmp", "bmp"],
  ["image/gif", "gif"],
  ["image/heic", "heic"],
  ["image/heif", "heif"],
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/tiff", "tiff"],
  ["image/webp", "webp"],
  ["video/3gpp", "3gp"],
  ["video/mp4", "mp4"],
  ["video/mpeg", "mpg"],
  ["video/quicktime", "mov"],
  ["video/webm", "webm"],
  ["audio/aac", "aac"],
  ["audio/amr", "amr"],
  ["audio/flac", "flac"],
  ["audio/mp4", "m4a"],
  ["audio/mpeg", "mp3"],
  ["audio/ogg", "ogg"],
  ["audio/opus", "opus"],
  ["audio/wav", "wav"],
  ["audio/webm", "weba"],
  ["application/pdf", "pdf"],
  [`${office}.wordprocessingml.document`, "docx"],
  [`${office}.spreadsheetml.sheet`, "xlsx"],
  [`${office}.presentationml.presentation`, "pptx"],
  ["text/plain", "txt"],
  ["text/csv", "csv"],
  ["application/zip", "zip"],
]);

export const storedType = (stated: string) => {
  const type = (stated.split(";")[0] ?? "").trim().toLowerCase();
  const extension = extensions.get(type);
  return extension === undefined ? undefined : { type, extension };
};

const longestName = 255;

const forbidden = [/\p{Cc}/gu, /[<>:"/\\|?*]/gu, /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu, /^\.+/u, /[. ]+$/u];

const statedExtension = /\.(?=[^.]*[a-z])[a-z0-9]{1,5}$/iu;

const reserved = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/iu;

const fitted = (text: string, bytes: number) => {
  let kept = "";
  for (const character of text) {
    if (Buffer.byteLength(kept + character) > bytes) break;
    kept += character;
  }
  return kept;
};

const joined = (stem: string, ending: string) => `${fitted(stem, longestName - Buffer.byteLength(ending))}${ending}`;

export const safeName = (stated: string, extension: string) => {
  const last = stated.toWellFormed().split(/[/\\]/u).at(-1) ?? "";
  const cleaned = forbidden.reduce((name, part) => name.replace(part, ""), last);
  const stem = cleaned.replace(statedExtension, "").replace(/[. ]+$/u, "");
  return joined(stem === "" ? "file" : reserved.test(stem) ? `_${stem}` : stem, `.${extension}`);
};

export const numbered = (name: string, number: number) => {
  const dot = name.lastIndexOf(".");
  return number === 1 ? name : joined(name.slice(0, dot), ` (${number})${name.slice(dot)}`);
};
