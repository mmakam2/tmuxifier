import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.js'],
    globalSetup: ['test/helpers/vitestTmux.js'], // no test reaches the runner's tmux server
    testTimeout: 20000,
    hookTimeout: 20000,
    fileParallelism: false,
  },
});
