// Bun.SQL types every column as `any`. These turn one column of a row into a
// checked value, so a schema change that the code missed fails loudly here
// instead of spreading a wrong type.

/**
 * Bun.SQL returns `bigint` columns as strings. Row ids stay far below 2^53, so
 * they are safe as numbers.
 */
export function parseRowId(value: unknown): number {
  const id = typeof value === "string" ? Number(value) : value;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
    throw new Error(`Expected a row id, got ${String(value)}.`);
  }
  return id;
}

export function parseText(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error(`Expected text, got ${typeof value}.`);
  }
  return value;
}

export function parseTextArray(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    !value.every((item) => typeof item === "string")
  ) {
    throw new Error("Expected a text array.");
  }
  return value;
}

export function parseInteger(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new Error(`Expected an integer, got ${String(value)}.`);
  }
  return value;
}

export function parseDate(value: unknown): Date {
  if (!(value instanceof Date)) {
    throw new Error(`Expected a timestamp, got ${typeof value}.`);
  }
  return value;
}
