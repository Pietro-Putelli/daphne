/**
 * Sets an environment variable for a test, or removes it for `undefined`.
 * Assigning `undefined` to `process.env` would store the text "undefined".
 */
export function setEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
