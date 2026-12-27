// Readers for tool input, which comes from the model and is untrusted. Each
// returns the value, undefined when the key is absent (or null), or
// `{ invalid }` with a reason the model can act on. Unknown keys are ignored:
// models sometimes add extra fields, and rejecting them only costs a step.

export type Invalid = { invalid: string };

export function isInvalid(value: unknown): value is Invalid {
  return (
    typeof value === "object" &&
    value !== null &&
    "invalid" in value &&
    typeof value.invalid === "string"
  );
}

export function readInputObject(
  input: unknown,
): Record<string, unknown> | Invalid {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { invalid: "The input must be a JSON object." };
  }
  return Object.fromEntries(Object.entries(input));
}

export function readText(
  input: Record<string, unknown>,
  key: string,
  { minLength = 1, maxLength }: { minLength?: number; maxLength: number },
): string | undefined | Invalid {
  const value = input[key];
  if (value === undefined || value === null) {
    return undefined;
  }

  if (typeof value !== "string") return { invalid: `${key} must be text.` };
  if (value.trim().length < minLength || value.length > maxLength) {
    return {
      invalid: `${key} must be ${minLength} to ${maxLength} characters.`,
    };
  }
  return value;
}

export function readTextList(
  input: Record<string, unknown>,
  key: string,
  { maxItems, maxLength }: { maxItems: number; maxLength: number },
): string[] | undefined | Invalid {
  const value = input[key];
  if (value === undefined || value === null) {
    return undefined;
  }

  if (
    !Array.isArray(value) ||
    !value.every((item) => typeof item === "string")
  ) {
    return { invalid: `${key} must be a list of text.` };
  }
  if (value.length > maxItems) {
    return { invalid: `${key} holds at most ${maxItems} values.` };
  }
  if (value.some((item) => item.length === 0 || item.length > maxLength)) {
    return {
      invalid: `Each ${key} value must be 1 to ${maxLength} characters.`,
    };
  }
  return value;
}

export function readInteger(
  input: Record<string, unknown>,
  key: string,
  { min, max }: { min: number; max: number },
): number | undefined | Invalid {
  const value = input[key];
  if (value === undefined || value === null) {
    return undefined;
  }

  if (!Number.isInteger(value) || Number(value) < min || Number(value) > max) {
    return { invalid: `${key} must be a whole number from ${min} to ${max}.` };
  }
  return Number(value);
}
