import {
  findDataSource,
  maxSearchTopK,
  tokenizerFor,
  searchDocuments,
  type DataSource,
  type SearchFilter,
  type SearchHit,
} from "./core";

// The search request shared by `bun run search` and `POST /api/search`:
// validates untrusted input, resolves data source names, then searches.

export type SearchRequest = {
  query: string;
  /**
   * The data sources to search, by name: always explicit, so a caller that
   * forgets them gets an error rather than everything.
   */
  dataSources: string[];
  topK?: number;
  filter?: SearchFilter;
};

/** Caps on one request, so a single call can't exhaust Postgres or OpenAI. */
export const searchLimits = {
  /** As many data sources as one request may search. */
  dataSources: 100,
  /** Values in one `in` or `not` list. */
  filterValues: 100,
  /** Far below the embedding model's 8,192-token input limit. */
  queryCharacters: 8_000,
};

export type SearchOutcome =
  | { kind: "found"; hits: SearchHit[] }
  | { kind: "invalid"; reason: string }
  | { kind: "unknown-data-sources"; names: string[] };

const defaultTopK = 16;

/** The embedding model's input limit. */
const maxQueryTokens = 8191;

export async function runSearch(
  request: SearchRequest,
): Promise<SearchOutcome> {
  if (typeof request.query !== "string" || request.query.trim() === "") {
    return { kind: "invalid", reason: "query must be non-empty text" };
  }
  if (request.query.length > searchLimits.queryCharacters) {
    return {
      kind: "invalid",
      reason: `query must be at most ${searchLimits.queryCharacters} characters`,
    };
  }
  const names = [...new Set(request.dataSources)];
  if (names.length === 0 || names.length > searchLimits.dataSources) {
    return {
      kind: "invalid",
      reason: `dataSources must name 1 to ${searchLimits.dataSources} data sources`,
    };
  }
  for (const list of [
    request.filter?.parents?.in,
    request.filter?.parents?.not,
    request.filter?.tags?.in,
    request.filter?.tags?.not,
  ]) {
    if (list && list.length > searchLimits.filterValues) {
      return {
        kind: "invalid",
        reason: `filter lists hold at most ${searchLimits.filterValues} values`,
      };
    }
  }
  const topK = request.topK ?? defaultTopK;
  if (!Number.isInteger(topK) || topK < 1 || topK > maxSearchTopK) {
    return {
      kind: "invalid",
      reason: `topK must be a whole number from 1 to ${maxSearchTopK}`,
    };
  }

  const found = await Promise.all(
    names.map(async (name) => ({
      name,
      dataSource: await findDataSource(name),
    })),
  );
  const missing = found.filter((entry) => !entry.dataSource);
  if (missing.length > 0) {
    return {
      kind: "unknown-data-sources",
      names: missing.map((entry) => entry.name),
    };
  }
  const dataSources: DataSource[] = found.flatMap((entry) =>
    entry.dataSource ? [entry.dataSource] : [],
  );
  // Characters don't bound tokens (an emoji can take several): count them
  // with each model's own tokenizer, so a long query is the caller's error,
  // not a failed embedding call.
  for (const model of new Set(dataSources.map((d) => d.embeddingModel))) {
    const tokens = tokenizerFor(model)?.encode(request.query).length ?? 0;
    if (tokens > maxQueryTokens) {
      return {
        kind: "invalid",
        reason: `query must be at most ${maxQueryTokens} tokens`,
      };
    }
  }

  return {
    kind: "found",
    hits: await searchDocuments({
      query: request.query,
      dataSources,
      topK,
      filter: request.filter,
    }),
  };
}

/**
 * Reads a search request from parsed JSON, or returns why it is invalid.
 * Times are ISO 8601 strings.
 */
export function parseSearchRequest(
  body: unknown,
): SearchRequest | { invalid: string } {
  if (!isRecord(body)) return { invalid: "the body must be a JSON object" };
  const { query, dataSources, topK, filter } = body;
  if (typeof query !== "string") return { invalid: "query must be text" };
  if (!isStringList(dataSources)) {
    return { invalid: "dataSources must be a list of names" };
  }
  if (topK !== undefined && typeof topK !== "number") {
    return { invalid: "topK must be a number" };
  }

  const parsedFilter: SearchFilter = {};
  if (filter !== undefined) {
    if (!isRecord(filter)) return { invalid: "filter must be an object" };
    for (const key of ["parents", "tags"] as const) {
      const value = filter[key];
      if (value === undefined) continue;
      if (!isRecord(value)) {
        return { invalid: `filter.${key} must be an object` };
      }
      const { in: inList, not: notList } = value;
      if (
        (inList !== undefined && !isStringList(inList)) ||
        (notList !== undefined && !isStringList(notList))
      ) {
        return { invalid: `filter.${key}.in and .not must be lists of text` };
      }
      parsedFilter[key] = { in: inList, not: notList };
    }
    const time = filter.sourceUpdatedAt;
    if (time !== undefined) {
      if (!isRecord(time)) {
        return { invalid: "filter.sourceUpdatedAt must be an object" };
      }
      const bounds: NonNullable<SearchFilter["sourceUpdatedAt"]> = {};
      for (const bound of ["gt", "gte", "lt", "lte"] as const) {
        const value = time[bound];
        if (value === undefined) continue;
        // ISO 8601 with a zone, so no bound depends on the server's zone.
        const date =
          typeof value === "string" &&
          /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(
            value,
          )
            ? new Date(value)
            : null;
        if (!date || Number.isNaN(date.getTime())) {
          return {
            invalid: `filter.sourceUpdatedAt.${bound} must be an ISO 8601 time with a zone`,
          };
        }
        bounds[bound] = date;
      }
      parsedFilter.sourceUpdatedAt = bounds;
    }
  }

  return { query, dataSources, topK, filter: parsedFilter };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringList(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}
