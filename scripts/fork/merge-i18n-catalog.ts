// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- a git merge driver; synchronous Node APIs keep it small
// Both sides append new keys at the end of a GT catalog, so a line merge conflicts on every
// upstream sync. This merges key by key and keeps each entry's text. A key both sides changed gets
// conflict markers of its own; a file in an unexpected shape falls back to git merge-file.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

const ENTRY_START = /^ {2}("(?:[^"\\]|\\.)*"):/;

type Catalog = Map<string, string>;

function parseCatalog(text: string): Catalog | undefined {
  const lines = text.replace(/\n$/, "").split("\n");
  if (lines[0] !== "{" || lines.at(-1) !== "}") return undefined;
  const chunks: string[][] = [];
  for (const line of lines.slice(1, -1)) {
    if (ENTRY_START.test(line)) chunks.push([line]);
    else if (chunks.length > 0) chunks.at(-1)!.push(line);
    else return undefined;
  }
  const catalog: Catalog = new Map();
  for (const chunk of chunks) {
    const entry = chunk.join("\n").replace(/,$/, "");
    catalog.set(JSON.parse(ENTRY_START.exec(entry)![1]!), entry);
  }
  return sameValue(serialize(catalog.values()), text) ? catalog : undefined;
}

type Item = string | { ours: string | undefined; theirs: string | undefined };

function serialize(items: Iterable<Item>) {
  const list = [...items];
  const lines = list.map((item, index) => {
    const comma = index < list.length - 1 ? "," : "";
    if (typeof item === "string") return item + comma;
    const side = (entry: string | undefined) => (entry === undefined ? [] : [entry + comma]);
    return [
      "<<<<<<< ours",
      ...side(item.ours),
      "=======",
      ...side(item.theirs),
      ">>>>>>> theirs",
    ].join("\n");
  });
  return `{\n${lines.join("\n")}\n}\n`;
}

function sameValue(a: string, b: string) {
  try {
    return JSON.stringify(JSON.parse(a)) === JSON.stringify(JSON.parse(b));
  } catch {
    return false;
  }
}

const valueOf = (entry: string | undefined) =>
  entry === undefined ? undefined : JSON.stringify(JSON.parse(`{${entry}}`));

// Theirs keeps its order, and keys only ours has follow it, so a sync leaves the fork's own keys
// together at the end.
export function mergeCatalogs(base: string, ours: string, theirs: string) {
  const [b, o, t] = [parseCatalog(base), parseCatalog(ours), parseCatalog(theirs)];
  if (!b || !o || !t) return undefined;
  const items: Item[] = [];
  let conflicts = 0;
  for (const key of new Set([...t.keys(), ...o.keys(), ...b.keys()])) {
    const [baseValue, ourValue, theirValue] = [b, o, t].map((c) => valueOf(c.get(key)));
    let entry: string | undefined;
    if (ourValue === theirValue || ourValue === baseValue) entry = t.get(key);
    else if (theirValue === baseValue) entry = o.get(key);
    else {
      conflicts++;
      items.push({ ours: o.get(key), theirs: t.get(key) });
      continue;
    }
    if (entry !== undefined) items.push(entry);
  }
  return { text: serialize(items), conflicts };
}

if (import.meta.main) {
  const [basePath, oursPath, theirsPath] = process.argv.slice(2);
  if (!basePath || !oursPath || !theirsPath) {
    console.error("Usage: merge-i18n-catalog.ts <base> <ours> <theirs>");
    process.exit(2);
  }
  const read = (path: string) => NodeFS.readFileSync(path, "utf8");
  const merged = mergeCatalogs(read(basePath), read(oursPath), read(theirsPath));
  if (merged !== undefined) {
    NodeFS.writeFileSync(oursPath, merged.text);
    process.exit(merged.conflicts === 0 ? 0 : 1);
  } else {
    const result = NodeChildProcess.spawnSync(
      "git",
      ["merge-file", "-L", "ours", "-L", "base", "-L", "theirs", oursPath, basePath, theirsPath],
      { stdio: "inherit" },
    );
    process.exit(result.status === 0 ? 0 : 1);
  }
}
