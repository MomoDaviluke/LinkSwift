import { defineConfig } from 'vitest/config';

// Vitest 3 defaults to the `forks` pool with one child process per CPU (19 on
// this 20-core Windows host) and `isolate: true`. In that mode every test file
// gets a freshly forked worker that is immediately recycled, which on Windows
// intermittently delivers a trailing MessagePort message after the child's
// child-process IPC channel closed. tinypool then throws an unhandled
// `ERR_IPC_CHANNEL_CLOSED` from `ProcessWorker.send`, failing the whole run
// with exit code 1 even though no test failed. Running all files sequentially
// in one forked worker (`singleFork`) keeps per-file isolation intact while
// avoiding the per-file fork/recycle churn entirely; the suite is I/O and timer
// bound, so wall-clock stays ~32s with all tests still collected and executed.
// `singleFork` already pins the pool to one worker internally, so no separate
// minWorkers/maxWorkers cap is needed here.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 30000,
    pool: 'forks',
    poolOptions: {
      forks: {
        singleFork: true
      }
    }
  }
});
