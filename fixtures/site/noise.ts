const areas = ["banner", "calendar", "footer", "gallery", "greeting", "help", "layout", "menu", "notices", "profile", "shortcuts", "weather"] as const;

export const noiseParts = areas.flatMap((area) => ["colours", "labels", "order", "rules", "shapes"].map((kind) => `${area}-${kind}`));

const words = ["anchor", "barrel", "beacon", "cable", "canvas", "copper", "current", "deck", "drift", "fender", "funnel", "gangway", "granite", "hatch", "keel", "ladder", "lantern", "mooring", "paddle", "pebble", "pulley", "rudder", "signal", "timber", "tunnel", "varnish", "whistle", "winch"] as const;

export const noiseOf = (part: string, turn: number) => {
  const size = 18 + ((noiseParts.indexOf(part) * 7) % 13);
  const word = (at: number) => words[(at * 11 + turn * 5 + part.length) % words.length] ?? words[0];
  const setting = (at: number) => ({
    key: `${part}.${word(at)}.${at}`,
    isOn: (at + turn) % 3 !== 0,
    weight: ((at * 37 + turn * 13) % 100) / 100,
    places: { narrow: [at % 4, (at * 3) % 7], wide: [at % 6, (at * 5) % 11] },
    label: `The ${word(at + 1)} beside the ${word(at + 9)} keeps the ${word(at + 17)} of the ${word(at + 4)}`,
    also: [word(at + 2), word(at + 6), word(at + 13)],
  });
  return { part, turn, settings: Array.from({ length: size }, (_, at) => setting(at)) };
};
