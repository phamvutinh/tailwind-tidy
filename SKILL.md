---
name: tailwind-tidy
description: Finds and removes redundant CSS in a Tailwind CSS codebase, then reports the result in one or two lines. Deletes dead classes, unused variables and keyframes, replaces custom CSS with Tailwind utilities, shortens class strings, and moves repeated ones into one shared component or utility. Use when the user asks to clean up, dedupe or refactor CSS or Tailwind classes, remove unused or dead CSS, find duplicated styles, or reduce stylesheet size.
license: MIT
compatibility: Needs Node.js 18+. Utility suggestions need Tailwind CSS 4.1.15 or newer installed in the project; dead CSS detection works with any version.
allowed-tools: Bash(node "${CLAUDE_SKILL_DIR}/scripts/scan.mjs" *)
---

# Tailwind Tidy

Remove CSS the project does not need and let Tailwind do the rest. The pages must look the same afterwards. Fewer lines is the goal, a new abstraction is not.

If the user only wants a check ("audit", "dry run", "what is unused"), do step 1, change nothing, and answer in two lines: what can go, and how much.

## 1. Measure

1. Read the project's own rules on styling (`CLAUDE.md`, `AGENTS.md`, design system docs). They win over this skill.
2. Run `git status`. Uncommitted work belongs to the user: keep it, and never reset, stash or check out files to undo your own edits.
3. Find the project's checks (typecheck, lint, tests, build) and run them now, so you know what already failed. If they fail only because generated code is missing, run the project's generate script first.
4. Scan and store the starting numbers:

```bash
node "${CLAUDE_SKILL_DIR}/scripts/scan.mjs" . --save
```

If the user named a folder, change only files in it, but still scan the whole project: a class can be used anywhere. Use `--limit 200` or `--json` for the full list, `--entry <file>` if the wrong stylesheet was picked.

The scan reads files as text. It is careful about calling something dead, but it proposes and you decide.

## 2. Delete what is dead

Work through these sections: dead rules, dead selectors, probably dead, unused variables, unused keyframes, unused `@utility`.

- Delete the whole rule, plus any `@media` block left empty and any comment that described it. In a selector list, remove only the dead selectors.
- "Probably dead" items: the word exists in the source (`status`, `main`), but not as a class. Open the place shown, and search for how the class could reach the page. No way to reach it means it is dead.
- "Unsure" items: search for how the name is built (`toast-${kind}`, a CMS, a library's own markup). Delete only when you can say why it is safe. Otherwise leave it.
- Leave generated files, vendored files, and CSS that a published package offers to its users.
- Theme tokens listed in a design system file are a palette, not dead code. Leave them unless that file drops them too.
- If most of a stylesheet turned out to be dead, read what is left of it yourself. Common words (`active`, `ok`) and rules under a scope that no longer renders them (`.old-page .field`) are hard for a scanner to call.
- Scan again. Removing a rule often frees a variable or keyframe. Repeat until nothing new appears.

## 3. Let Tailwind replace the rest

Take the sections in this order. The first ones are the safest.

1. **Shorter with the same result.** Apply as listed (`w-4 h-4` → `size-4`, `min-h-[36px]` → `min-h-9`). The project's own Tailwind computed these. A px value becomes rem, which is the same size at the default root font size. One risk: if a component joins class strings without merging them (no `tailwind-merge`), a caller's class may have been winning only by order. Check those components' callers.
2. **Variables declared again.** Delete the copies if the original always loads on the same pages. Keep the ones listed after "keep": another scope changes them, so the copy is a reset. A light rule and its dark twin go together, so remove a variable from both or from neither.
3. **Rules with the same body.** Merge them if they style the same kind of thing.
4. **Custom classes that utilities can replace.** Put the utilities in the markup and delete the rule. Best when the class is used in one or two places. Check three things first:
   - Another rule may have been winning, or losing, against this class, such as `.page h2`. Unlayered CSS beats every Tailwind utility.
   - Tests or scripts may select the class (`querySelector`, Playwright, analytics).
   - A string with too many utilities to read is worse than a well-named class. Leave those.
5. **Repeated class strings**, exact and almost the same. Choose the first option that fits:

| What repeats | Do this |
| --- | --- |
| The same element inside one list | Render it with a loop |
| The same markup and classes in several files | Use the component that already exists, or extract one |
| The same element with small differences | Add a variant or prop to the existing component |
| The same look on different kinds of elements | One `@utility name { @apply … }` (Tailwind v3: a class in `@layer components`) |
| The same raw value, such as a color, size or shadow | One `@theme` token (v3: `theme.extend`) |

Extract only when the copies mean the same thing and would change together, and there are three or more, or two long ones. Leave short layout strings such as `flex items-center gap-2`: naming them hides more than it saves. Stop when only such strings are left: the count does not have to reach zero. Search for an existing component before you write one, and follow the project's naming and folders.

The project may restyle a Tailwind class (`.marketing .text-primary { … }`). The scan skips those names. Do the same.

## 4. Prove nothing broke

1. Run the project's checks again, including the build. Fix what you broke. If you cannot, undo that one change by editing it back.
2. If you changed anything in step 3 beyond the first item, compare the affected pages before and after, in light and dark mode and at a phone width. Look for a mock mode or a dev server that starts without secrets. Comparing computed styles of every element finds more than comparing screenshots by eye.
3. Do not commit, and do not install packages, unless the user asked.

## 5. Report in one or two lines

```bash
node "${CLAUDE_SKILL_DIR}/scripts/scan.mjs" . --compare
```

This prints the measured difference. Your whole final message is one or two lines, in the user's language: what got better, with these numbers, and whether the checks pass. No headings, no lists. Name a new shared component if you added one. Example:

> Removed 78 dead classes and 12 unused variables: CSS is 1,020 lines shorter (-22%).
> 22 repeated class strings are now 9, and 190 were shortened. Build and tests pass.

If a check fails, could not run, or you could not look at the pages, the second line must say so. If nothing was redundant, say that in one line.
