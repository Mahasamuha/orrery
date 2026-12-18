// @ts-check
import starlight from '@astrojs/starlight';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';
import starlightLinksValidator from 'starlight-links-validator';
import starlightTypeDoc, { typeDocSidebarGroup } from 'starlight-typedoc';

// Published to GitHub Pages at https://mahasamuha.github.io/orrery/ (see .github/workflows/docs.yml).
export default defineConfig({
  site: 'https://mahasamuha.github.io',
  base: '/orrery',
  integrations: [
    starlight({
      title: 'Orrery SDK',
      description: 'Writing Orrery modules with @mahasamuha/orrery-kit',
      social: [{ icon: 'github', label: 'GitHub', href: 'https://github.com/Mahasamuha/orrery' }],
      customCss: ['./src/styles/custom.css'],
      plugins: [
        // Fails the build on broken internal links and anchors.
        starlightLinksValidator(),
        // API reference generated from the kit's JSDoc into src/content/docs/api (gitignored).
        starlightTypeDoc({
          entryPoints: [
            '../../packages/orrery-kit/src/index.ts',
            '../../packages/orrery-kit/src/testing/index.ts',
          ],
          tsconfig: '../../packages/orrery-kit/tsconfig.json',
          output: 'api',
          sidebar: { label: 'API reference', collapsed: true },
          typeDoc: {
            excludePrivate: true,
            excludeInternal: true,
            treatWarningsAsErrors: true,
            // With two entry points the default README entry pages aren't generated.
            entryFileName: 'index',
            // Hide members inherited from outside the kit (Error's stack, cause, captureStackTrace...).
            plugin: [
              fileURLToPath(new URL('./typedoc/hide-external-inherited.mjs', import.meta.url)),
              // Runs TypeDoc's validation, which starlight-typedoc skips, and fails on warnings.
              fileURLToPath(new URL('./typedoc/validate.mjs', import.meta.url)),
            ],
            // Every public item needs a doc comment; with treatWarningsAsErrors a gap fails the build.
            validation: { notDocumented: true },
            // TypeDoc's default kinds plus class constructors. Parameters are left out: their types
            // are documented, and @param is used where a meaning isn't clear from the type.
            requiredToBeDocumented: [
              'Enum',
              'EnumMember',
              'Variable',
              'Function',
              'Class',
              'Interface',
              'Property',
              'Method',
              'Accessor',
              'TypeAlias',
              'Constructor',
            ],
            // Anonymous constructor types (`new () => ...`) in signatures; no comment can reach them.
            intentionallyNotDocumented: [
              '@mahasamuha/orrery-kit.ModuleManifest.module.__type',
              '@mahasamuha/orrery-kit.ModuleManifest.tools.__type',
              '@mahasamuha/orrery-kit.defineModule.C.__type',
              '@mahasamuha/orrery-kit/testing.createTestClient.C.__type',
            ],
          },
        }),
      ],
      sidebar: [
        { label: 'Overview', link: '/' },
        {
          label: 'Guide',
          items: [
            { label: 'Writing a module', slug: 'guide/modules' },
            { label: 'Tools', slug: 'guide/tools' },
            { label: 'Module settings', slug: 'guide/settings' },
            { label: 'Linking accounts', slug: 'guide/linking' },
            { label: 'Account API', slug: 'guide/account' },
            { label: 'The console', slug: 'guide/console' },
            { label: 'Errors', slug: 'guide/errors' },
            { label: 'Testing', slug: 'guide/testing' },
            { label: 'Running a worker', slug: 'guide/running' },
            { label: 'Deploying', slug: 'guide/deploying' },
          ],
        },
        {
          label: 'Modules',
          items: [{ label: 'tasks (Vikunja)', slug: 'modules/tasks' }],
        },
        typeDocSidebarGroup,
        { label: 'Working on these docs', slug: 'contributing' },
      ],
    }),
  ],
});
