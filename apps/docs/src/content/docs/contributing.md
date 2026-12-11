---
title: Working on these docs
description: How this site is built, where pages live, and how it is deployed.
---

The site is an Astro Starlight app in `apps/docs`, part of the pnpm workspace.

## Commands

Run these from the repo root:

```sh
pnpm docs         # dev server with live reload
pnpm docs:build   # production build into apps/docs/dist
```

`pnpm docs:build` is what CI runs. It fails on broken internal links and anchors (`starlight-links-validator`) and on TypeDoc warnings (`treatWarningsAsErrors`), so run it before pushing a docs change.

## Where things live

- Guide pages are Markdown in `apps/docs/src/content/docs/guide/`, and this page is `apps/docs/src/content/docs/contributing.md`. Each starts with frontmatter (`title`, `description`). Starlight renders the title as the page heading, so a page does not start with a `# ` heading.
- The sidebar is defined in `apps/docs/astro.config.mjs`. A new page needs an entry there.
- The tasks module page, `apps/docs/src/content/docs/modules/tasks.mdx`, imports `modules/tasks/README.md` and renders it. Edit the README, not the page. The page supplies the title and frontmatter.
- Link between pages with absolute paths that include the base, for example `/orrery/guide/linking/`. Anchors follow Starlight's heading slugs, for example `/orrery/guide/running/#startup-order`.

## The API reference is generated

The API reference under `apps/docs/src/content/docs/api/` is generated at build time by `starlight-typedoc` from the JSDoc in `packages/orrery-kit` (entry points `src/index.ts` and `src/testing/index.ts`). The directory is gitignored. To change what the reference says, edit the JSDoc in the code. TypeDoc warnings, such as an unresolved `{@link}` target, fail the build.

Generated page slugs are the lowercased file path without `.md`. After a build, check `apps/docs/src/content/docs/api/` for the exact slug before linking to a symbol, for example `/orrery/api/mahasamuha/orrery-kit/functions/startorrery/`.

## Deployment

`.github/workflows/docs.yml` builds the site on every pull request and on pushes to `main`, and deploys to GitHub Pages from `main` only (also runnable by hand with `workflow_dispatch`). The site is published at `https://mahasamuha.github.io/orrery/`.

In the repository settings, Pages must use "GitHub Actions" as its source. With any other source the deploy job has nothing to publish to.
