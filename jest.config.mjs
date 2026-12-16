/** @type {import('jest').Config} */
const config = {
  // Reset mock call history before every test, so tests don't affect each other
  clearMocks: true,

  // Collect test coverage on every run and write the report to coverage/
  collectCoverage: true,
  coverageDirectory: 'coverage',
  // Use Node's built-in (V8) coverage instead of Babel instrumentation
  coverageProvider: 'v8',

  // Run tests in a plain Node.js environment (no browser APIs)
  testEnvironment: 'node',
};

export default config;
