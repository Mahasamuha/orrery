import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: ['packages/*', 'modules/*', 'apps/*'],
    passWithNoTests: true,
  },
});
