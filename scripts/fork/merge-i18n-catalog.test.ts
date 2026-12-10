import { expect, it } from "vite-plus/test";

import { mergeCatalogs } from "./merge-i18n-catalog.ts";

const catalog = (...entries: string[]) => `{\n${entries.map((e) => `  ${e}`).join(",\n")}\n}\n`;
const plural = ['"p": [', '    ["count", "plural", { "one": "1", "other": "n" }]', "  ]"].join(
  "\n",
);

it("keeps keys both sides appended, theirs first, without conflicts", () => {
  const base = catalog('"a": "A"');
  const ours = catalog('"a": "A"', '"fork": "F"', plural);
  const theirs = catalog('"a": "A"', '"upstream": "U"');
  expect(mergeCatalogs(base, ours, theirs)).toEqual({
    text: catalog('"a": "A"', '"upstream": "U"', '"fork": "F"', plural),
    conflicts: 0,
  });
});

it("takes the side that changed or removed a key", () => {
  const base = catalog('"a": "A"', '"b": "B"', '"c": "C"');
  const ours = catalog('"a": "A2"', '"b": "B"', '"c": "C"');
  const theirs = catalog('"a": "A"', '"c": "C3"');
  expect(mergeCatalogs(base, ours, theirs)).toEqual({
    text: catalog('"a": "A2"', '"c": "C3"'),
    conflicts: 0,
  });
});

it("marks only the keys both sides changed differently", () => {
  const base = catalog('"a": "A"', '"b": "B"');
  const ours = catalog('"a": "fork"', '"b": "B"');
  const theirs = catalog('"a": "upstream"', '"b": "B"', '"c": "C"');
  expect(mergeCatalogs(base, ours, theirs)).toEqual({
    text: [
      "{",
      "<<<<<<< ours",
      '  "a": "fork",',
      "=======",
      '  "a": "upstream",',
      ">>>>>>> theirs",
      '  "b": "B",',
      '  "c": "C"',
      "}",
      "",
    ].join("\n"),
    conflicts: 1,
  });
});

it("gives up on a file it cannot split into one entry per key", () => {
  const base = catalog('"a": "A"');
  expect(mergeCatalogs(base, '{"a": "A", "b": "B"}\n', base)).toBeUndefined();
  expect(mergeCatalogs(base, catalog('"a": "A"', '"b": <<<'), base)).toBeUndefined();
});
