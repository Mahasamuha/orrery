import { defineProject } from 'vitest/config';

export default defineProject({
  test: {
    name: 'orrery-kit',
    include: ['src/**/*.test.ts'],
  },
});
