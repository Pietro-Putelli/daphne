// Bun.SQL types every column as `any`. These turn one column of a row into a
// checked value, so a schema change that the code missed fails loudly here
// instead of spreading a wrong type.

/**
 * Reads an id column as a number. Bun.SQL returns `bigint` columns as strings;
 * row ids stay far below 2^53, so they are safe as numbers. Anything else
 * becomes NaN, which `isRowId` rejects.
 */
export function rowIdNumber(value: unknown): number {
  if (typeof value === "number") return value;
  return typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
}

/**
 * Whether the number can be a row id: a positive safe integer, as every
 * `GENERATED ALWAYS AS IDENTITY` id is. The branded-id guards build on this.
 */
export function isRowId(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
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

export function parseBoolean(value: unknown): boolean {
  if (typeof value !== "boolean") {
    throw new Error(`Expected a boolean, got ${typeof value}.`);
  }
  return value;
}

export function parseDate(value: unknown): Date {
  if (!(value instanceof Date)) {
    throw new Error(`Expected a timestamp, got ${typeof value}.`);
  }
  return value;
}
