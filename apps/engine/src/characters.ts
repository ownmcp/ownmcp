export const charactersOf = (text: string) => {
  try {
    return Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text), ({ segment }) => segment);
  } catch {
    return Array.from(text);
  }
};
