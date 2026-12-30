const longestHump = 15;

const mostDigits = 8;

const longestOdd = 4;

const longestCount = 3;

const longestYear = 4;

const isWord = (segment: string) => {
  const humps = segment.match(/\p{Lu}?\p{Ll}+|\p{Lu}+/gu) ?? [];
  return humps.join("") === segment && humps.every(({ length }) => length <= longestHump) && segment.length >= 3 * humps.length;
};

export const isPlain = (value: string): boolean => {
  const segments = value.split(/[^\p{L}\p{N}]+/u).filter((segment) => segment !== "");
  const numbers = segments.filter((segment) => /^\d+$/u.test(segment));
  if (numbers.some(({ length }) => length > (numbers.length < segments.length ? longestCount : longestYear))) return false;
  const others = segments.filter((segment) => !/^\d+$/u.test(segment) && !isWord(segment));
  return (value.match(/\d/gu)?.length ?? 0) <= mostDigits && others.length <= 1 && others.every(({ length }) => length <= longestOdd);
};
