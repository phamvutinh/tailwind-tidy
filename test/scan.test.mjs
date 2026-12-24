// Run: node --test test/
// The Tailwind tests need Tailwind v4 in a node_modules folder at or above the current directory.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCAN = path.join(path.dirname(fileURLToPath(import.meta.url)), "../scripts/scan.mjs");

let modules = process.cwd();
const hasTailwind = (dir) => ["node", "vite", "postcss", "turbopack", "cli"].some((p) => fs.existsSync(path.join(dir, "node_modules/@tailwindcss", p)));
while (!hasTailwind(modules) && modules !== path.dirname(modules)) modules = path.dirname(modules);
const tailwind = { skip: hasTailwind(modules) ? false : "Tailwind v4 is not installed" };

function project(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tidy-"));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  if (!tailwind.skip) fs.symlinkSync(path.join(modules, "node_modules"), path.join(dir, "node_modules"));
  return dir;
}
const run = (dir, ...args) => execFileSync("node", [SCAN, dir, ...args], { encoding: "utf8" });
const scan = (files) => JSON.parse(run(project(files), "--json"));

test("finds dead rules and keeps used ones", () => {
  const r = scan({
    "a.css": ".used { color: red }\n.gone { color: red }\n.used, .gone-too { margin: 0 }\n.used:not(.never) { top: 0 }\n@media print { .gone:hover { top: 0 } }",
    "a.html": '<p class="used">',
  });
  assert.deepEqual(r.deadRules.map((d) => d.at), ["a.css:2", "a.css:5"]);
  assert.deepEqual(r.deadSelectors.map((d) => d.dead), [[".gone-too"]]);
});

test("does not call runtime-built or library classes dead", () => {
  const r = scan({
    "a.css": ".btn-big { top: 0 }\n.fade-enter-active { top: 0 }\n.recharts-line { top: 0 }\n.cardWide { top: 0 }\n.icon-x { top: 0 }",
    "a.tsx": "const c = `btn-${size}`; const d = 'icon-' + name; styles.cardWide",
    "package.json": '{"dependencies":{"recharts":"1"}}',
  });
  assert.deepEqual(r.deadRules, []);
  assert.equal(r.maybeDeadRules.length, 4);
});

test("handles nesting, strings, comments and url()", () => {
  const r = scan({
    "a.css": '/* .c { } */\n.a { background: url(data:x;y{z}); &.b { content: "}"; } .dead { top: 0 } }\n.last { top: 0 }',
    "b.scss": ".card { // it's fine\n  &-title { top: 0 }\n  &-old { top: 0 }\n}",
    "a.html": '<p class="a b last card card-title">',
  });
  assert.deepEqual(r.deadRules.map((d) => d.classes), [["dead"], ["card-old"]]);
});

test("finds unused variables and keyframes, not theme tokens in use", () => {
  const r = scan({
    "a.css": "@theme { --color-brand: red; --color-old: blue; --text-lead: 1rem; --text-lead--line-height: 2; }\n:root { --x: 1px; --y: 2px }\np { width: var(--x) }\n@keyframes spin-old { to { top: 0 } }\n@keyframes pop { to { top: 0 } }\np { animation: pop 1s }",
    "a.html": '<p class="bg-brand/50 text-lead">',
  });
  assert.deepEqual(r.unusedVars.map((v) => v.name), ["--color-old", "--y"]);
  assert.deepEqual(r.unusedKeyframes.map((k) => k.name), ["spin-old"]);
});

test("finds re-declared variables per theme and rules with the same body", () => {
  const r = scan({
    "a.css": ":root { --a: 1; --b: 2; --c: 3 }\n.dark { --a: 4; --b: 5; --c: 6 }\n.box { --a: 1; --b: 2; --c: 3 }\n.dark .box { --a: 1; --b: 2; --c: 3 }\n.p { top: 0; left: 0; color: red }\n.q { left: 0; top: 0; color: red }",
    "a.html": '<p class="box dark p q">',
  });
  assert.deepEqual(r.redeclaredVars.map((v) => v.selector), [".box"]);
  assert.equal(r.duplicateRules.length, 1);
});

test("keeps a re-declared variable that another scope changes", () => {
  const vars = "--a: 1; --b: 2; --c: 3; --d: 4";
  const r = scan({ "a.css": ":root { " + vars + " }\n.shell { --d: 9 }\n.box { " + vars + " }", "a.html": '<p class="shell"><p class="box">' });
  assert.deepEqual(r.redeclaredVars[0].vars, ["--a", "--b", "--c"]);
  assert.deepEqual(r.redeclaredVars[0].keep, ["--d"]);
});

test("uses the project's Tailwind to shorten and convert", tailwind, () => {
  const long = "flex w-4 h-4 min-h-[36px] text-primary items-center";
  const r = scan({
    "a.css": '@import "tailwindcss";\n@theme { --color-muted: var(--muted) }\n:root { --muted: gray }\n.site .text-primary { color: blue }\n.row { display: flex; padding: 0 10px; color: var(--muted) }\n.row:hover { opacity: 0.5 }\n.odd { display: flex; mask-border: none }\n.one { color: red }\n.two { color: blue }',
    "a.tsx": [1, 2, 3].map(() => '<p className="' + long + '" />').join("\n") + '<p className="site row" /><p className="odd" /><p className="one two" />',
  });
  assert.equal(r.tailwind, "loaded");
  assert.equal(r.shorten.length, 1);
  assert.match(r.shorten[0].change, /size-4/);
  assert.match(r.shorten[0].change, /min-h-9/);
  assert.doesNotMatch(r.shorten[0].change, /primary/);
  assert.equal(r.repeatedLists[0].count, 3);
  assert.deepEqual(r.convertible.map((c) => c.class), ["row"]);
  assert.deepEqual(new Set(r.convertible[0].utilities.split(" ")), new Set(["flex", "py-0", "px-2.5", "text-muted", "hover:opacity-50"]));
});

test("does not swap a value for a token that a scope changes", tailwind, () => {
  const r = scan({
    "a.css": '@import "tailwindcss";\n@theme { --radius-control: 10px; --radius-card: 17px }\n.stage { --radius-control: 999px }',
    "a.html": '<div class="stage flex w-full rounded-[10px]"><p class="flex w-full rounded-[17px]">',
  });
  assert.deepEqual(r.shorten.map((s) => s.change), ["rounded-[17px] → rounded-card"]);
});

test("lists classes that are only mentioned outside class strings", () => {
  const r = scan({ "a.css": ".status { top: 0 }\n.badge { top: 0 }", "a.tsx": 'const status = 1; // status\n<p className={cn("badge")} />' });
  assert.deepEqual(r.deadRules, []);
  assert.deepEqual(r.weakClasses.map((w) => w.class), ["status"]);
});

test("does not match px to rem when the root font size differs", tailwind, () => {
  const r = scan({ "a.css": '@import "tailwindcss";\nhtml { font-size: 62.5% }', "a.html": '<p class="flex min-h-[36px] w-full">' });
  assert.deepEqual(r.shorten, []);
});

test("reports at most two lines", () => {
  const dir = project({ "a.css": ".gone { color: red }\n.used { top: 0 }", "a.html": '<p class="used">' });
  const file = path.join(dir, "before.json");
  run(dir, "--save", file);
  assert.match(run(dir, "--compare", file), /^Nothing changed/);
  fs.writeFileSync(path.join(dir, "a.css"), ".used { top: 0 }");
  const report = run(dir, "--compare", file).trim();
  assert.ok(report.split("\n").length <= 2);
  assert.match(report, /lines 2 → 1 \(-50%\).*dead classes 1 → 0/);
});
