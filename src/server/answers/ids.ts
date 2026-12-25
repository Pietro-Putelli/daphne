import { isValidDocumentId, type DataSource } from "@/server/documents";

// The ids the answer tools show the model and accept from it:
// `<data source>/<path>`, e.g. `ops/runbooks/failover.md`. A folder id ends in
// "/" (`ops/runbooks/`), and `ops/` is the data source's root. Data source
// names never contain "/", so an id splits at its first "/".
//
// Every id the model sends goes through `parseId` before any read: it is the
// only place that turns model input into a data source, and it never returns
// one outside the conversation's scope.

export type ParsedId = {
  dataSource: DataSource;
  /** The path inside the data source: "" for the root, "…/" for a folder. */
  path: string;
};

/**
 * Splits `id` into a data source of `scope` and a path, or says why it can't.
 * Rejects data sources outside `scope` and any path `isValidDocumentId` does.
 *
 * A bare data source name (`ops`) is read as its root (`ops/`): models often
 * leave the slash out, and refusing cost a whole step. It can't be mistaken
 * for a document, whose id always has a "/".
 */
export function parseId(
  id: string,
  scope: DataSource[],
): ParsedId | { invalid: string } {
  const slash = id.indexOf("/");
  if (slash <= 0) {
    const root = scope.find((candidate) => candidate.name === id);
    if (root) return { dataSource: root, path: "" };

    const names = scope.map((candidate) => candidate.name).join(", ");
    return {
      invalid: `"${id}" is not an id: ids look like <data source>/<path>, and the data sources are ${names}.`,
    };
  }

  const name = id.slice(0, slash);
  const path = id.slice(slash + 1);
  const dataSource = scope.find((candidate) => candidate.name === name);
  if (!dataSource) {
    const names = scope.map((candidate) => candidate.name).join(", ");
    return {
      invalid: `"${name}" is not one of this conversation's data sources: ${names}.`,
    };
  }

  // A folder's path ends in "/": check its segments without that last one.
  const segments = path.endsWith("/") ? path.slice(0, -1) : path;
  if (path !== "" && !isValidDocumentId(segments)) {
    return {
      invalid: `"${id}" is not a valid id: it has an empty, "." or ".." segment, or a character no id has.`,
    };
  }

  return { dataSource, path };
}

/** Like `parseId`, but the id must name a folder or a data source root. */
export function parseFolderId(
  id: string,
  scope: DataSource[],
): ParsedId | { invalid: string } {
  const parsed = parseId(id, scope);
  if ("invalid" in parsed) return parsed;

  if (parsed.path !== "" && !parsed.path.endsWith("/")) {
    return { invalid: `"${id}" is not a folder id: folder ids end in "/".` };
  }
  return parsed;
}

export function formatId(dataSource: DataSource, path: string): string {
  return `${dataSource.name}/${path}`;
}
