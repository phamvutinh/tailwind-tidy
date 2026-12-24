#!/usr/bin/env node
// tailwind-tidy scanner. Finds redundant CSS and class strings. No dependencies, no network.
// Read-only: the only file it ever writes is the --save snapshot.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const HELP = `Usage: node scan.mjs [project-root] [options]

  --save [file]      also store the numbers, to compare against later
  --compare [file]   print a report of at most two lines: stored numbers vs now
  --entry <file>     Tailwind entry stylesheet (default: auto-detected)
  --rem <px>         root font size used to match px values (default: 16)
  --limit <n>        findings shown per section (default: 25)
  --json             print every finding as JSON
`;

// ---------- arguments ----------
const argv = process.argv.slice(2);
const opts = { limit: 25, rem: 16 };
let rootArg;
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  const next = () => (argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : undefined);
  if (arg === "--help" || arg === "-h") {
    console.log(HELP);
    process.exit(0);
  } else if (arg === "--json") opts.json = true;
  else if (arg === "--save") opts.save = next() ?? true;
  else if (arg === "--compare") opts.compare = next() ?? true;
  else if (arg === "--entry") opts.entry = next();
  else if (arg === "--rem") opts.rem = Number(next());
  else if (arg === "--limit") opts.limit = Number(next());
  else if (!arg.startsWith("--") && !rootArg) rootArg = arg;
  else fail("Unknown option: " + arg + "\n\n" + HELP);
}
if (!(opts.rem > 0) || !(opts.limit > 0)) fail("--rem and --limit need a positive number");
const root = path.resolve(rootArg ?? ".");
if (!fs.existsSync(root)) fail("No such folder: " + root);

function fail(message) {
  console.error(message);
  process.exit(2);
}

// ---------- files ----------
const STYLE = /\.(css|scss|less)$/;
const SOURCE =
  /\.(jsx?|tsx?|[mc][jt]s|vue|svelte|astro|html?|mdx|json|php|erb|haml|slim|twig|hbs|handlebars|liquid|njk|ejs|pug|py|rb|ex|exs|heex|eex|templ|go|cshtml|razor|rs|elm|kt|java|cljs)$/;
const SKIP_DIR =
  /(^|\/)(node_modules|dist|build|out|coverage|vendor|storybook-static|\.(?!storybook)[^/]+)\//;
const SKIP_FILE = /(\.min\.(css|js)|(^|\/)(package-lock|composer|tsconfig[^/]*)\.json|\.d\.ts)$/;

function listFiles() {
  try {
    const out = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 1 << 28,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (out) return [...new Set(out.split("\0"))].filter(Boolean);
  } catch {
    // Not a git repository: walk the folder instead.
  }
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = dir ? dir + "/" + entry.name : entry.name;
      if (entry.isDirectory()) {
        if (!SKIP_DIR.test(rel + "/")) walk(rel);
      } else if (entry.isFile()) found.push(rel);
    }
  };
  walk("");
  return found;
}

const styles = [];
const sources = [];
for (const file of listFiles()) {
  if (SKIP_DIR.test(file) || SKIP_FILE.test(file)) continue;
  const isStyle = STYLE.test(file);
  if (!isStyle && !SOURCE.test(file)) continue;
  const abs = path.join(root, file);
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    continue; // deleted in the working tree, still in the index
  }
  if (!stat.isFile() || stat.size > 1_500_000) continue;
  (isStyle ? styles : sources).push({ file, text: fs.readFileSync(abs, "utf8") });
}

// ---------- CSS parser: just enough to get rules, declarations and line numbers ----------
const blank = (s) => s.replace(/[^\n]/g, " ");

function lineIndex(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  return (offset) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

function parseCss({ file, text }) {
  let css = text.replace(/\/\*[\s\S]*?\*\//g, blank);
  if (!file.endsWith(".css")) css = css.replace(/(^|[^:"'(])\/\/[^\n]*/g, (m, p) => p + blank(m.slice(p.length)));
  const lineAt = lineIndex(css);
  const tree = { prelude: "", decls: [], children: [], statements: [], parent: null };
  let node = tree;
  let start = 0;
  let depth = 0;
  const flush = (end) => {
    const raw = css.slice(start, end).trim();
    if (raw.startsWith("@")) node.statements.push(raw);
    else if (raw) {
      const colon = raw.indexOf(":");
      if (colon > 0) {
        const at = start + css.slice(start, end).search(/\S/);
        node.decls.push({
          prop: raw.slice(0, colon).trim(),
          value: raw.slice(colon + 1).trim().replace(/\s+/g, " "),
          line: lineAt(at),
        });
      }
    }
  };
  for (let i = 0; i < css.length; i++) {
    const c = css[i];
    if (c === "\\") i++;
    else if (c === '"' || c === "'") {
      for (i++; i < css.length && css[i] !== c && css[i] !== "\n"; i++) if (css[i] === "\\") i++;
    } else if (c === "#" && css[i + 1] === "{") i = css.indexOf("}", i) < 0 ? css.length : css.indexOf("}", i);
    else if (c === "(") depth++;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (depth) continue;
    else if (c === ";") {
      flush(i);
      start = i + 1;
    } else if (c === "{") {
      const raw = css.slice(start, i);
      const at = start + Math.max(0, raw.search(/\S/));
      const child = {
        file,
        prelude: raw.trim().replace(/\s+/g, " "),
        line: lineAt(at),
        decls: [],
        children: [],
        statements: [],
        parent: node,
      };
      node.children.push(child);
      node = child;
      start = i + 1;
    } else if (c === "}") {
      flush(i);
      node.endLine = lineAt(i);
      node = node.parent ?? tree;
      start = i + 1;
    }
  }
  return { file, css, tree };
}

/** Removes ":not(...)", ":is(...)" and friends: a class in there does not have to exist. */
function stripFunctional(selector) {
  let out = "";
  for (let i = 0; i < selector.length; i++) {
    const m = /^::?[\w-]+\(/.exec(selector.slice(i));
    if (!m) {
      out += selector[i];
      continue;
    }
    let level = 1;
    i += m[0].length;
    for (; i < selector.length && level; i++) level += selector[i] === "(" ? 1 : selector[i] === ")" ? -1 : 0;
    i--;
  }
  return out;
}

function splitTop(text, separator = ",") {
  const parts = [];
  let level = 0;
  let current = "";
  for (const c of text) {
    if (c === "(" || c === "[") level++;
    if (c === ")" || c === "]") level--;
    if (c === separator && !level) {
      parts.push(current.trim());
      current = "";
    } else current += c;
  }
  return [...parts, current.trim()].filter(Boolean);
}

const classesIn = (selector) =>
  [
    ...stripFunctional(selector)
      .replace(/\[[^\]]*\]/g, "")
      .matchAll(/\.(-?(?:[_a-zA-Z]|\\.)(?:[\w-]|\\.)*)/g),
  ].map((m) => m[1].replace(/\\(.)/g, "$1"));

const parsed = styles.map(parseCss);
const rules = []; // every style rule, with nesting resolved
const atRules = [];
const applied = []; // text of @apply and @source inline(...)
(function visit(nodes, context) {
  for (const node of nodes) {
    const here = { ...context };
    if (node.prelude.startsWith("@")) {
      const name = /^@([\w-]+)/.exec(node.prelude)?.[1] ?? "";
      const arg = node.prelude.slice(name.length + 1).trim();
      atRules.push({ node, name, arg });
      node.at = name;
      here.at = [...context.at, node.prelude];
      if (name === "utility") here.selectors = ["." + arg];
    } else if (!context.at.some((a) => /^@(-\w+-)?keyframes/.test(a))) {
      const own = splitTop(node.prelude);
      node.selectors = context.selectors.length
        ? context.selectors.flatMap((p) => own.map((s) => (s.includes("&") ? s.replaceAll("&", p) : p + " " + s))).slice(0, 200)
        : own;
      node.context = context.at;
      here.selectors = node.selectors;
      rules.push(node);
    }
    for (const s of node.statements) if (/^@(apply|source)\b/.test(s)) applied.push(s);
    visit(node.children, here);
  }
})(
  parsed.flatMap((p) => {
    for (const s of p.tree.statements) if (/^@source\b/.test(s)) applied.push(s);
    return p.tree.children;
  }),
  { at: [], selectors: [] },
);

// ---------- what the source code mentions ----------
const words = new Set();
const dynamicPrefixes = new Set();
for (const text of [...sources.map((s) => s.text), ...applied]) {
  for (const m of text.matchAll(/[\w-]+/g)) words.add(m[0]);
  // "btn-${x}", 'btn-' + x, "btn-" .. x, "btn-#{x}", "btn-{{ x }}"
  for (const m of text.matchAll(/([\w-]*\w-|\w+-[\w-]*\w|--)(?:\$\{|#\{|\{\{|<\?|["'`]\s*(?:\+|\.\.?\s))/g)) dynamicPrefixes.add(m[1]);
}
for (const { css } of parsed)
  for (const m of css.matchAll(/\[class[*^|~]?=\s*["']?([\w-]+)/g)) dynamicPrefixes.add(m[1]);
const suffixes = new Set();
for (const word of words) for (let i = word.indexOf("-", 1); i > 0; i = word.indexOf("-", i + 1)) suffixes.add(word.slice(i + 1));
const allSource = sources.map((s) => s.text).join("\n");

const packages = new Set();
for (const { file, text } of sources) {
  if (path.basename(file) !== "package.json") continue;
  try {
    const pkg = JSON.parse(text);
    for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }))
      for (const part of dep.replace("@", "").split(/[/-]/)) if (part.length > 3) packages.add(part.toLowerCase());
  } catch {
    // Not valid JSON: no library names from this one.
  }
}

const camel = (s) => s.replace(/-+(\w)/g, (_, c) => c.toUpperCase());
const VUE_TRANSITION = /-(enter|leave|appear|exit|move)(-(from|active|to|done))?$/;

// Words inside class attributes, class helpers, class lists and selectors. A class that is only
// mentioned elsewhere ("status" in a sentence, "main" as a tag) is probably not used as a class.
const classWords = new Set();
const classStrings = []; // sets of words that sit on the same element
function balanced(text, from) {
  let level = 0;
  for (let i = from; i < text.length && i < from + 6000; i++) {
    if ("({[".includes(text[i])) level++;
    else if (")}]".includes(text[i]) && --level === 0) return text.slice(from, i + 1);
  }
  return text.slice(from, from + 6000);
}
for (const { file, text } of sources) {
  if (file.endsWith(".json")) continue;
  const strings = [];
  for (const m of text.matchAll(/[cC]lass(?:es|Names?)?["']?\s*(?:=>|[=:])\s*(["'`{])/g)) {
    const at = m.index + m[0].length - 1;
    strings.push(m[1] === "{" ? balanced(text, at) : text.slice(at, text.indexOf(m[1], at + 1) + 1));
  }
  for (const m of text.matchAll(/\b(?:cn|cx|clsx|cva|tv|twMerge|twJoin|class[nN]ames|classList\.\w+|getElementsByClassName|toHaveClass)\(/g))
    strings.push(balanced(text, m.index + m[0].length - 1));
  for (const s of strings) {
    const found = new Set([...s.matchAll(/(["'`])((?:(?!\1)[\s\S])*)\1/g)].flatMap((q) => q[2].match(/[\w-]+/g) ?? []));
    // Nested quotes can hide words from the line above, so take every word of a mixed template too.
    if (s.includes("`")) for (const w of s.match(/[\w-]+/g) ?? []) found.add(w);
    for (const w of found) classWords.add(w);
    classStrings.push(found);
  }
  for (const m of text.matchAll(/["'`\s,>+~(]\.([a-zA-Z_][\w-]*)|\b(?:styles?|css|classes)\.(\w+)/g)) classWords.add(m[1] ?? m[2]);
}
for (const text of applied) for (const w of text.match(/[\w-]+/g) ?? []) classWords.add(w);

const moduleClasses = new Set();
for (const rule of rules) if (/\.module\.\w+$/.test(rule.file)) for (const c of rule.selectors.flatMap(classesIn)) moduleClasses.add(c);

/** null = in use; otherwise { sure, why } */
function deadness(name) {
  if (words.has(name) || (moduleClasses.has(name) && words.has(camel(name)))) return null;
  if (/[^\w-]/.test(name) && allSource.includes(name)) return null;
  const prefix = [...dynamicPrefixes].find((p) => name.startsWith(p));
  if (prefix) return { sure: false, why: "may be built from " + prefix + "…" };
  if (VUE_TRANSITION.test(name)) return { sure: false, why: "looks like a transition class" };
  const head = name.toLowerCase().split(/[-_]/)[0];
  if ([...packages].some((p) => p === head || (head.length > 4 && p.includes(head))))
    return { sure: false, why: "may come from the package " + head };
  return { sure: true };
}

// ---------- dead rules ----------
const classRules = new Map(); // class -> rules that mention it
for (const rule of rules)
  for (const name of new Set(rule.selectors.flatMap(classesIn))) classRules.set(name, [...(classRules.get(name) ?? []), rule]);
const verdicts = new Map([...classRules.keys()].map((name) => [name, deadness(name)]));

const deadRules = [];
const maybeDeadRules = [];
const deadSelectors = [];
const reported = new Set();
for (const rule of rules) {
  let up = rule.parent;
  while (up && !reported.has(up)) up = up.parent;
  if (up) continue; // its parent is already listed
  const state = rule.selectors.map((s) => {
    const hits = classesIn(s).map((c) => [c, verdicts.get(c)]).filter(([, v]) => v);
    return hits.find(([, v]) => v.sure) ?? hits[0];
  });
  const where = { at: rule.file + ":" + rule.line, lines: rule.endLine - rule.line + 1, selector: rule.prelude };
  if (state.every(Boolean)) {
    reported.add(rule);
    const unsure = state.find(([, v]) => !v.sure);
    if (unsure) maybeDeadRules.push({ ...where, why: unsure[1].why });
    else deadRules.push({ ...where, classes: [...new Set(state.map(([c]) => c))] });
  } else if (state.some((s) => s?.[1].sure))
    deadSelectors.push({ ...where, dead: rule.selectors.filter((_, i) => state[i]?.[1].sure) });
}
const deadClasses = [...verdicts].filter(([, v]) => v?.sure).map(([name]) => name);

const weakClasses = [];
for (const [name, own] of classRules) {
  if (verdicts.get(name) || classWords.has(name) || moduleClasses.has(name) || !/^[\w-]+$/.test(name)) continue;
  if ([...dynamicPrefixes].some((p) => name.startsWith(p)) || own.every((r) => reported.has(r))) continue;
  const word = new RegExp("(?<![\\w-])" + name + "(?![\\w-])");
  const hit = sources.find((s) => word.test(s.text));
  const line = hit ? hit.text.slice(0, hit.text.search(word)).split("\n").length : 0;
  weakClasses.push({ class: name, rules: own.map((r) => r.file + ":" + r.line), mention: hit ? hit.file + ":" + line : "" });
}
weakClasses.sort((a, b) => b.rules.length - a.rules.length);

// ---------- unused @utility, @keyframes, variables ----------
const cssRefs = new Set();
for (const { css } of parsed)
  for (const m of css.matchAll(/(?<![\w-])--[\w-]+/g)) {
    const before = css.slice(Math.max(0, m.index - 12), m.index).trimEnd();
    const isDefinition = /^\s*:/.test(css.slice(m.index + m[0].length)) && !/[(,]$/.test(before);
    if (!isDefinition && !before.endsWith("@property")) cssRefs.add(m[0]);
  }

const THEME_SPACES =
  /^--(color|font-weight|font|text-shadow|text|tracking|leading|breakpoint|container|spacing|radius|inset-shadow|drop-shadow|shadow|blur|perspective|aspect|ease|animate)-(.+)$/;
const unusedVars = [];
const seenVars = new Map();
const collectVars = (node, inTheme) => {
  for (const d of node.decls)
    if (d.prop.startsWith("--")) {
      const entry = seenVars.get(d.prop) ?? { name: d.prop, at: [], theme: false };
      entry.at.push(node.file + ":" + d.line);
      entry.theme ||= inTheme;
      seenVars.set(d.prop, entry);
    }
  for (const child of node.children) collectVars(child, inTheme || child.at === "theme");
};
for (const { tree } of parsed) collectVars(tree, false);
const BUILT_IN_THEME = /^--(default-|font-(sans|mono|serif)$|spacing$|color-(white|black)$)/;
for (const { name, at, theme } of seenVars.values()) {
  if (cssRefs.has(name) || words.has(name) || name.includes("*")) continue;
  if (theme) {
    if (BUILT_IN_THEME.test(name) || name.indexOf("--", 2) > 0) continue;
    const token = THEME_SPACES.exec(name)?.[2];
    if (token && (suffixes.has(token) || words.has(token))) continue;
  }
  const prefix = [...dynamicPrefixes].find((p) => p.startsWith("--") && name.startsWith(p));
  unusedVars.push({ name, at, sure: !prefix });
}

const unusedKeyframes = [];
const unusedUtilities = [];
for (const { node, name, arg } of atRules) {
  const at = node.file + ":" + node.line;
  if (/keyframes$/.test(name)) {
    const key = arg.replace(/["']/g, "");
    const word = new RegExp("(?<![\\w-])" + key.replace(/[^\w-]/g, "\\$&") + "(?![\\w-])", "g");
    const inCss = parsed.some(({ css }) =>
      [...css.matchAll(word)].some((m) => !/keyframes\s+["']?$/.test(css.slice(Math.max(0, m.index - 30), m.index))),
    );
    if (!inCss && !words.has(key)) unusedKeyframes.push({ name: key, at });
  }
  if (name === "utility") {
    const functional = arg.endsWith("-*");
    const used = functional ? [...words].some((w) => w.startsWith(arg.slice(0, -1))) : !deadness(arg)?.sure;
    if (!used) unusedUtilities.push({ name: arg, at });
  }
}

// ---------- duplicate rules and re-declared variables ----------
const byBody = new Map();
for (const rule of rules) {
  if (rule.decls.length < 3 || reported.has(rule)) continue;
  const body = rule.decls.map((d) => d.prop + ":" + d.value).sort().join(";");
  if (rule.decls.every((d) => d.prop.startsWith("--"))) continue;
  const key = rule.context.filter((a) => !a.startsWith("@layer")).join("|") + "{" + body;
  byBody.set(key, [...(byBody.get(key) ?? []), rule]);
}
const duplicateRules = [...byBody.values()]
  .filter((group) => group.length > 1)
  .map((group) => ({ declarations: group[0].decls.length, rules: group.map((r) => r.file + ":" + r.line + " " + r.prelude) }));

const isBase = (s) => /^(:root|html|:host)$/.test(s);
const isDark = (s) => /^(:root|html)?(\.dark|\[data-(theme|mode)=["']?dark["']?\])$/.test(s);
const baseVars = { light: new Map(), dark: new Map() };
const plain = (rule) => rule.context.every((a) => a.startsWith("@layer"));
for (const rule of rules.filter(plain))
  for (const [mode, test] of [["light", isBase], ["dark", isDark]])
    if (rule.selectors.some(test)) for (const d of rule.decls) if (d.prop.startsWith("--")) baseVars[mode].set(d.prop, d.value);
// Variables that do not have one value everywhere: a scope, a theme or a media query changes them.
const varValues = new Map();
const noteVars = (node, selector) => {
  for (const d of node.decls)
    if (d.prop.startsWith("--")) {
      const values = varValues.get(d.prop) ?? new Map();
      values.set(d.value, [...(values.get(d.value) ?? []), selector]);
      varValues.set(d.prop, values);
    }
  for (const child of node.children) noteVars(child, child.prelude);
};
for (const { tree } of parsed) noteVars(tree, "");
const changesBetweenScopes = (name) => (varValues.get(name)?.size ?? 0) > 1;

const redeclaredVars = [];
for (const rule of rules.filter(plain)) {
  if (rule.selectors.some((s) => isBase(s) || isDark(s))) continue;
  const mode = rule.selectors.every((s) => /\.dark\b|dark["']?\]/.test(s)) ? "dark" : "light";
  const same = rule.decls.filter((d) => d.prop.startsWith("--") && baseVars[mode].get(d.prop) === d.value).map((d) => d.prop);
  // Another scope that changes the variable may sit between :root and this rule. Then the copy is a reset.
  const isTwin = (s) => (mode === "light" ? /\.dark\b|dark["']?\]/.test(s) : rule.prelude.endsWith(" " + s));
  const changedBy = (name) =>
    [...varValues.get(name).values()].flat().filter((s) => s !== rule.prelude && !isTwin(s) && !splitTop(s).some((x) => isBase(x) || isDark(x)) && !s.startsWith("@theme") && (rules.find((r) => r.prelude === s)?.decls.some((d) => d.prop === name && d.value !== baseVars[mode].get(name)) ?? true));
  const resets = same.filter((name) => changedBy(name).length);
  const vars = same.filter((name) => !resets.includes(name));
  if (vars.length > 2) redeclaredVars.push({ at: rule.file + ":" + rule.line, selector: rule.prelude, sameAs: mode === "dark" ? "the dark theme" : ":root", vars, keep: resets, changedBy: [...new Set(resets.flatMap(changedBy))] });
}

// ---------- Tailwind, using the project's own install ----------
const entry =
  opts.entry ??
  parsed
    .filter(({ css, tree }) => /@import\s+["']tailwindcss(\/|["'])|@tailwind\s+(utilities|base)/.test(css) && tree)
    .sort((a, b) => b.css.length - a.css.length)[0]?.file;

function findPackage(name, from) {
  for (let dir = from; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, "node_modules", name);
    if (fs.existsSync(path.join(candidate, "package.json"))) return fs.realpathSync(candidate);
    if (dir === path.dirname(dir)) return null;
  }
}

async function loadTailwind() {
  if (!entry) return { reason: "no Tailwind entry stylesheet found (use --entry)" };
  const entryDir = path.dirname(path.resolve(root, entry));
  const bases = [entryDir, ...sources.filter((s) => path.basename(s.file) === "package.json").map((s) => path.dirname(path.join(root, s.file)))];
  let nodeDir;
  for (const base of bases) {
    nodeDir ??= findPackage("@tailwindcss/node", base);
    for (const plugin of ["vite", "postcss", "turbopack", "webpack", "cli"]) {
      const dir = nodeDir ? null : findPackage("@tailwindcss/" + plugin, base);
      if (dir) nodeDir ??= findPackage("@tailwindcss/node", dir);
    }
  }
  if (!nodeDir) return { reason: "Tailwind v4 is not installed here" };
  try {
    const node = await import(pathToFileURL(path.join(nodeDir, "dist/index.mjs")).href);
    const ds = await node.__unstable__loadDesignSystem(fs.readFileSync(path.resolve(root, entry), "utf8"), { base: entryDir });
    if (typeof ds.canonicalizeCandidates !== "function") return { reason: "this Tailwind is too old, 4.1.15 or newer is needed" };
    return { ds };
  } catch (error) {
    return { reason: "could not load " + entry + ": " + String(error.message).split("\n")[0] };
  }
}
const { ds, reason: tailwindMissing } = await loadTailwind();

// px to rem matching is only right when 1rem really is --rem px.
const rootSize = rules.filter((r) => r.selectors.some(isBase)).flatMap((r) => r.decls).find((d) => d.prop === "font-size")?.value;
const remIsSafe = !rootSize || rootSize === "100%" || rootSize === opts.rem + "px" || argv.includes("--rem");
const canonical = (list, collapse = true) => ds.canonicalizeCandidates(list, { collapse, ...(remIsSafe && { rem: opts.rem }) });

const knownCache = new Map();
const V3_LOOK = /^(-?(p|m|w|h|gap|text|bg|border|rounded|flex|grid|items|justify|font|leading|tracking|shadow|ring|space|size|min|max|inset|top|left|right|bottom|z|opacity|transition|duration|ease|cursor|overflow|object|col|row|self|place|divide|outline)[xytrbl]?(-\S+)?|flex|grid|block|hidden|inline|relative|absolute|fixed|sticky|truncate|uppercase|italic|underline)$/;
const bareUtility = (c) => c.replace(/^(?:[\w@/-]+(?:\[[^\]]*\])?:|\[[^\]]*\]:)+/, "").replace(/^!|!$/g, "");
function isUtility(token) {
  if (!knownCache.has(token)) {
    let known = false;
    try {
      known = ds ? ds.candidatesToCss([token])[0] !== null : V3_LOOK.test(bareUtility(token));
    } catch {
      // Odd token that Tailwind cannot parse: not a utility.
    }
    knownCache.set(token, known);
  }
  return knownCache.get(token);
}

// Utilities the project's own CSS restyles (".marketing .text-primary { … }"). They no longer mean
// what Tailwind says, so never suggest swapping to or from them.
const restyled = (token) => classRules.has(bareUtility(token)) || classRules.has(token);

// ---------- class strings ----------
const lists = []; // every class string: { at, file, tokens }
for (const { file, text } of sources) {
  if (/\.json$/.test(file) || /\.(test|spec)\.\w+$/.test(file)) continue;
  const lineAt = lineIndex(text);
  const seen = new Set();
  const patterns = [
    /\bclass(?:Name)?\s*=\s*(["'])([^"'<>]*?)\1/g,
    /(["'])((?:(?!\1)[^\\\n])*)\1/g,
    /(`)([^`]*)`/g,
  ];
  for (const pattern of patterns)
    for (const m of text.matchAll(pattern)) {
      const body = m[2].replace(/[^\s]*\$\{[^{}]*\}[^\s]*/g, " ");
      const at = m.index + m[0].length;
      if (seen.has(at) || body.length > 2000 || /[;=]|\$\{/.test(body.replace(/\[[^\]]*\]/g, ""))) continue;
      const tokens = body.split(/\s+/).filter(Boolean);
      if (tokens.length < (pattern === patterns[0] ? 1 : 2) || tokens.filter(isUtility).length < tokens.length * 0.6) continue;
      seen.add(at);
      lists.push({ file, at: file + ":" + lineAt(m.index), tokens });
    }
}

const exact = new Map();
for (const list of lists) {
  if (list.tokens.length < 4) continue;
  const key = [...new Set(list.tokens)].sort().join(" ");
  exact.set(key, [...(exact.get(key) ?? []), list]);
}
const repeatedLists = [...exact.values()]
  .filter((g) => g.length > 2 || (g.length === 2 && g[0].tokens.length > 7))
  .map((g) => ({ classes: g[0].tokens.join(" "), count: g.length, at: g.map((l) => l.at), wasted: (g.length - 1) * g[0].tokens.join(" ").length }))
  .sort((a, b) => b.wasted - a.wasted);

// Class strings that are almost the same: a shared core of 6+ classes in 3+ different strings.
const nearRepeats = [];
{
  const pool = [...exact.entries()].map(([key, g]) => ({ set: new Set(key.split(" ")), at: g.map((l) => l.at) })).filter((l) => l.set.size > 5);
  const taken = new Set();
  for (const seed of pool) {
    if (taken.has(seed)) continue;
    let core = seed.set;
    const group = [seed];
    for (const other of pool) {
      if (other === seed || taken.has(other)) continue;
      const shared = new Set([...core].filter((c) => other.set.has(c)));
      if (shared.size > 5 && shared.size >= Math.max(seed.set.size, other.set.size) * 0.7) {
        core = shared;
        group.push(other);
      }
    }
    if (group.length < 3) continue;
    for (const l of group) taken.add(l);
    nearRepeats.push({ core: [...core].join(" "), at: group.flatMap((l) => l.at) });
  }
  nearRepeats.sort((a, b) => b.at.length * b.core.length - a.at.length * a.core.length);
}

const cssCache = new Map();
/** Variables a utility reads and properties it sets. */
function facts(token) {
  if (!cssCache.has(token)) {
    const css = (ds.candidatesToCss([token])[0] ?? "").replace(/@property[^{]*\{[^}]*\}/g, "");
    cssCache.set(token, {
      vars: new Set([...css.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1])),
      props: new Set([...css.matchAll(/^\s*([\w-]+):\s/gm)].map((m) => m[1])),
    });
  }
  return cssCache.get(token);
}
/** A literal value may not become a token that some scope or theme changes: 13px is not --text-small everywhere. */
const unsafeToken = (token, from) => {
  const before = new Set(from.flatMap((t) => [...facts(t).vars]));
  return [...facts(token).vars].some((v) => changesBetweenScopes(v) && !before.has(v));
};
/** Shortest list with the same result. Leaves "[.x_&]:" variants alone: their replacements lose specificity. */
function simplify(tokens) {
  let input = tokens.filter((t) => !/^[^\s]*\[[^\]]*&[^\]]*\]:/.test(t));
  for (let round = 0; round < 6; round++) {
    const next = canonical(input);
    const bad = next.filter((t) => !input.includes(t) && unsafeToken(t, input));
    if (!bad.length) return [...next, ...tokens.filter((t) => !input.includes(t))];
    const props = new Set(bad.flatMap((t) => [...facts(t).props]));
    input = input.filter((t) => ![...facts(t).props].some((p) => props.has(p)));
  }
  return tokens;
}

const shorter = new Map();
let shortenable = 0;
for (const list of lists) {
  const known = list.tokens.filter((t) => isUtility(t) && !restyled(t));
  let next = known;
  if (ds) {
    try {
      next = simplify(known);
    } catch {
      continue;
    }
  }
  const from = [...new Set(known.filter((t) => !next.includes(t)))];
  const to = next.filter((t) => !known.includes(t));
  if (to.some(restyled)) continue;
  const repeated = known.filter((t, i) => known.indexOf(t) !== i);
  if (!from.length && !repeated.length) continue;
  shortenable++;
  const key = from.length ? from.join(" ") + " → " + (to.join(" ") || "(drop, another class already wins)") : repeated.join(" ") + " → listed twice, keep one";
  shorter.set(key, [...(shorter.get(key) ?? []), list.at]);
}
const shorten = [...shorter].map(([change, at]) => ({ change, at })).sort((a, b) => b.at.length - a.at.length);

// ---------- custom classes that plain utilities can replace ----------
const convertible = [];
if (ds) {
  const themeColor = new Map(); // "var(--muted)" or "#fff" -> "muted"
  for (const { node, name } of atRules)
    if (name === "theme") for (const d of node.decls) if (d.prop.startsWith("--color-")) themeColor.set(d.value.toLowerCase(), d.prop.slice(8));
  const color = (prefix, value) => {
    const token = themeColor.get(value.toLowerCase());
    if (token) return prefix + "-" + token;
    const variable = /^var\((--[\w-]+)\)$/.exec(value)?.[1];
    return variable ? prefix + "-(color:" + variable + ")" : /^(#|rgb|hsl|oklch)/.test(value) ? prefix + "-[" + value.replace(/\s+/g, "_") + "]" : null;
  };
  const arbitrary = (prop, value) => "[" + prop + ":" + value.replace(/\s+/g, "_") + "]";
  const toUtilities = ({ prop, value }) => {
    if (/!important$/.test(value) || prop.startsWith("--") || prop.startsWith("$")) return null;
    const parts = splitTop(value, " ");
    if (prop === "color") return [color("text", value) ?? arbitrary(prop, value)];
    if (/^background(-color)?$/.test(prop) && color("bg", value)) return [color("bg", value)];
    if (prop === "border-color" && color("border", value)) return [color("border", value)];
    if (prop === "border-radius" && parts.length === 1) return ["rounded-[" + value + "]"];
    if (prop === "border" && parts.length === 3 && parts[1] === "solid" && color("border", parts[2])) return [arbitrary("border-width", parts[0]), color("border", parts[2])];
    if (prop === "opacity" && Number.isInteger(value * 100)) return ["opacity-" + value * 100];
    if (/^(padding|margin)$/.test(prop) && parts.length === 2) return [arbitrary(prop + "-block", parts[0]), arbitrary(prop + "-inline", parts[1])];
    return [arbitrary(prop, value)];
  };
  const PSEUDO = { "": "", ":hover": "hover:", ":focus": "focus:", ":focus-visible": "focus-visible:", ":focus-within": "focus-within:", ":active": "active:", ":disabled": "disabled:", "::before": "before:", "::after": "after:" };
  for (const [name, own] of classRules) {
    if (verdicts.get(name) || new Set(own.map((r) => r.file)).size > 1 || !/^[\w-]+$/.test(name)) continue;
    const variants = own.map((r) => (r.selectors.length === 1 && plain(r) && !r.children.length && !r.statements.length ? PSEUDO[r.selectors[0].slice(name.length + 1)] : undefined));
    if (own.some((r) => !r.selectors.every((s) => s.startsWith("." + name))) || variants.includes(undefined)) continue;
    const raw = own.flatMap((r, i) => r.decls.map((d) => toUtilities(d)?.map((u) => variants[i] + u)));
    if (!raw.length || raw.includes(undefined) || raw.length > 14) continue;
    let utilities;
    try {
      utilities = canonical(raw.flat());
    } catch {
      continue;
    }
    // A leftover [prop:value] or an unknown class means there is no clean utility for it.
    if (utilities.some((u) => unsafeToken(u, raw.flat()))) continue;
    // Another custom class on the same element that sets the same property: the winner could change.
    const props = new Set(own.flatMap((r) => r.decls.map((d) => d.prop.split("-")[0])));
    const partners = new Set(classStrings.filter((s) => s.has(name)).flatMap((s) => [...s]));
    partners.delete(name);
    const styles = (r, p) => r.selectors.some((s) => classesIn(s.split(/[\s>+~]+/).pop()).includes(p));
    if ([...partners].some((p) => classRules.get(p)?.some((r) => styles(r, p) && r.decls.some((d) => props.has(d.prop.split("-")[0]))))) continue;
    if (utilities.some((u) => /^\[/.test(bareUtility(u)) || !isUtility(u) || restyled(u))) continue;
    const word = new RegExp("(?<![\\w-])" + name + "(?![\\w-])", "g");
    const users = sources.flatMap((s) => (s.text.match(word) ?? []).map(() => s.file));
    convertible.push({ class: name, at: own[0].file + ":" + own[0].line, lines: own.reduce((n, r) => n + r.endLine - r.line + 1, 0), utilities: utilities.join(" "), usedIn: users });
  }
  convertible.sort((a, b) => a.usedIn.length - b.usedIn.length || b.lines - a.lines);
}

// ---------- output ----------
const stats = {
  cssLines: styles.reduce((n, s) => n + s.text.split("\n").filter((l) => l.trim()).length, 0),
  customClasses: classRules.size,
  deadClasses: deadClasses.length,
  unusedVars: unusedVars.filter((v) => v.sure).length,
  variables: seenVars.size,
  unusedKeyframes: unusedKeyframes.length,
  repeatedLists: repeatedLists.length + nearRepeats.length,
  shortenable,
  classChars: lists.reduce((n, l) => n + l.tokens.join(" ").length, 0),
};
const snapshot = (value) =>
  value === true ? path.join(os.tmpdir(), "tailwind-tidy-" + createHash("sha1").update(root).digest("hex").slice(0, 10) + ".json") : path.resolve(value);

if (opts.compare) {
  const file = snapshot(opts.compare);
  if (!fs.existsSync(file)) fail("No saved numbers at " + file + ". Run with --save before changing anything.");
  console.log(report(JSON.parse(fs.readFileSync(file, "utf8")), stats));
  process.exit(0);
}
if (opts.save) fs.writeFileSync(snapshot(opts.save), JSON.stringify(stats));

function report(before, now) {
  const n = (x) => x.toLocaleString("en-US");
  const moved = (label, key) => (before[key] === now[key] ? null : label + " " + n(before[key]) + " → " + n(now[key]));
  const percent = before.cssLines ? Math.round(((now.cssLines - before.cssLines) / before.cssLines) * 100) : 0;
  const css = [
    before.cssLines === now.cssLines ? null : moved("lines", "cssLines") + " (" + (percent > 0 ? "+" : "") + percent + "%)",
    moved("custom classes", "customClasses"),
    moved("dead classes", "deadClasses"),
    moved("unused variables", "unusedVars"),
    moved("unused keyframes", "unusedKeyframes"),
  ].filter(Boolean);
  const markup = [
    moved("repeated class strings", "repeatedLists"),
    moved("class strings that could be shorter", "shortenable"),
    moved("characters of classes", "classChars"),
  ].filter(Boolean);
  if (!css.length && !markup.length) return "Nothing changed: no redundant CSS was removed.";
  return [css.length && "CSS: " + css.join(", ") + ".", markup.length && "Tailwind: " + markup.join(", ") + "."].filter(Boolean).join("\n");
}

const findings = { deadRules, deadSelectors, maybeDeadRules, weakClasses, unusedVars, unusedKeyframes, unusedUtilities, redeclaredVars, duplicateRules, convertible, shorten, repeatedLists, nearRepeats };
if (opts.json) {
  // Synchronous write: process.stdout can be cut short when piped.
  fs.writeSync(1, JSON.stringify({ root, entry, tailwind: tailwindMissing ?? "loaded", stats, ...findings }, null, 1) + "\n");
} else {
  const places = (at, max = 4) => at.slice(0, max).join(", ") + (at.length > max ? " +" + (at.length - max) + " more" : "");
  const section = (title, items, line) => {
    if (!items.length) return;
    console.log("\n## " + title + " (" + items.length + ")");
    for (const item of items.slice(0, opts.limit)) console.log("- " + line(item));
    if (items.length > opts.limit) console.log("- … " + (items.length - opts.limit) + " more (--limit or --json)");
  };
  console.log(styles.length + " stylesheets, " + sources.length + " source files, " + lists.length + " class strings");
  console.log("Tailwind: " + (tailwindMissing ? "not used, " + tailwindMissing + ". Utility suggestions are off." : "loaded from " + entry));
  if (ds && !remIsSafe) console.log("Root font size is " + rootSize + ": px values are not matched to the rem scale (set --rem to force).");
  console.log("Totals: " + JSON.stringify(stats));
  section("Dead rules: class never mentioned in source", deadRules, (r) => r.at + " (" + r.lines + " lines) " + r.selector);
  section("Dead selectors inside live rules", deadSelectors, (r) => r.at + " drop: " + r.dead.join(", "));
  section("Unsure, check by hand", maybeDeadRules, (r) => r.at + " " + r.selector + " [" + r.why + "]");
  section("Probably dead: the word appears in source, but never as a class", weakClasses, (w) => "." + w.class + "  rules: " + places(w.rules, 3) + "  word seen at " + w.mention);
  section("Unused variables", unusedVars, (v) => v.name + " " + places(v.at) + (v.sure ? "" : " [unsure: names built at runtime]"));
  section("Unused keyframes", unusedKeyframes, (k) => k.name + " " + k.at);
  section("Unused @utility", unusedUtilities, (u) => u.name + " " + u.at);
  section("Variables declared again with the same value", redeclaredVars, (r) => r.at + " " + r.selector + " repeats " + r.vars.length + " from " + r.sameAs + ": " + places(r.vars, 6) + (r.keep.length ? "\n    keep " + r.keep.join(", ") + ": changed by " + places(r.changedBy, 3) : ""));
  section("Rules with the same body", duplicateRules, (d) => d.declarations + " declarations: " + places(d.rules));
  section("Custom classes that utilities can replace", convertible, (c) => c.at + " ." + c.class + " → " + c.utilities + "  (" + c.usedIn.length + "× in " + places([...new Set(c.usedIn)], 2) + ")");
  section("Shorter with the same result", shorten, (s) => s.change + "  ×" + s.at.length + "  " + places(s.at, 3));
  section("Repeated class strings", repeatedLists, (r) => "×" + r.count + " " + r.classes + "\n    " + places(r.at));
  section("Almost the same class strings (shared core)", nearRepeats, (r) => "×" + r.at.length + " " + r.core + "\n    " + places(r.at));
}
