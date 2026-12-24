# Tailwind Tidy

A [Claude Code](https://claude.com/claude-code) skill that removes redundant CSS from a Tailwind project, keeps the pages looking the same, and tells you the result in one or two lines.

![Running /tailwind-tidy: it scans the project, deletes dead CSS, replaces repeated buttons with one component, runs the checks and reports that CSS went from 100 to 16 lines](assets/demo.gif)

*A real run on a small demo project, replayed at higher speed. The full run took 39 seconds.*

First full run, on a copy of a production Next.js + Vite monorepo:

> CSS went from 4,649 to 2,865 lines (-38%), custom classes from 309 to 155, and 188 class strings were shortened.
> Typecheck, lint, tests and build pass. No visual difference found in light and dark mode, on desktop and phone.

## Install

```bash
npx skills add phamvutinh/tailwind-tidy
```

Or copy it by hand, for all your projects:

```bash
git clone https://github.com/phamvutinh/tailwind-tidy ~/.claude/skills/tailwind-tidy
```

Then type `/tailwind-tidy` in Claude Code, or just ask: "clean up the unused CSS". For a check without any changes: `/tailwind-tidy audit only`.

## What it does

| Finds | Does |
| --- | --- |
| Classes, variables, keyframes and `@utility` that nothing uses | Deletes them |
| Custom classes that are only plain declarations | Replaces them with utilities |
| `w-4 h-4`, `min-h-[36px]`, `text-(--muted)` | Writes `size-4`, `min-h-9`, `text-muted` |
| The same class string in many files | Moves it to one component, variant or `@utility` |
| Variables declared again with the same value | Keeps one |

## Why not just ask Claude to clean up the CSS?

Because a guess is not good enough when you delete code. The skill ships a scanner that gives Claude facts first:

- **It uses your Tailwind, not a lookup table.** Suggestions come from the Tailwind version and theme installed in your project, so your own tokens are used too.
- **It knows when a swap is not safe.** If `.app-shell` changes `--text-small`, or your CSS restyles `.text-primary`, it does not suggest that token.
- **It separates "dead" from "maybe".** Names built at runtime (`btn-${size}`), library classes and transition classes are listed for review, not deleted.
- **The report is measured.** The numbers come from a scan before and after.

The scanner has no dependencies, sends nothing over the network and never edits your code. You can run it alone:

```bash
node scripts/scan.mjs path/to/project
```

## Requirements

- Node.js 18 or newer
- Tailwind CSS 4.1.15 or newer for utility suggestions. Dead CSS detection works with any version, or without Tailwind.

## Limits

- It reads CSS, SCSS and Less files. `<style>` blocks in Vue, Svelte and Astro files are not scanned.
- It reads files as text, so a class that shares its name with a common word can be missed. It prefers missing one to deleting one in use.
- Class names stored in a database or CMS are invisible to it. Review the diff before you commit.

## Development

```bash
node --test test/
```

Run it from a folder with Tailwind v4 in `node_modules` to include the Tailwind tests.

## License

[MIT](LICENSE). Made by [phamvutinh](https://github.com/phamvutinh). If it saved you some CSS, a star helps others find it.
