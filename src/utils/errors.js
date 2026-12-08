// Errors the services throw on purpose when a request can't be completed
// because of the client: something doesn't exist, or isn't in the right
// state. The controllers turn them into 4xx responses, so they're logged as
// warnings, not errors.
const EXPECTED_ERRORS = new Set([
  'User not found',
  'Email already in use',
  'Listing not found',
  'Listing is not active',
  'Pending offer already exists',
  'Deal not found',
  'Deal is no longer pending',
]);

export const isExpectedError = e => EXPECTED_ERRORS.has(e?.message);
