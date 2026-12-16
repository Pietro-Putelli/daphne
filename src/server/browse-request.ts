import {
  defaultBrowseLimit,
  findDataSource,
  findDocuments,
  listFolder,
  maxBrowseLimit,
  type DataSource,
  type DocumentRevision,
} from "./core";

// The browse request behind `GET /api/browse`: validates the untrusted query
// string, resolves data source names, then lists a folder or finds
// documents.

/** What browse shows of a document: no hashes or storage details. */
export type BrowseDocument = {
  dataSource: string;
  documentId: string;
  revisionId: number;
  title: string;
  mimeType: string;
  tags: string[];
  parents: string[];
  sourceUpdatedAt: Date;
  textSize: number;
  chunkCount: number;
};

export type BrowseOutcome =
  | {
      kind: "folder";
      folders: string[];
      documents: BrowseDocument[];
      nextAfter: string | null;
    }
  | { kind: "found"; documents: BrowseDocument[] }
  | { kind: "invalid"; reason: string }
  | { kind: "unknown-data-sources"; names: string[] };

const limits = {
  dataSources: 100,
  tags: 100,
  titleCharacters: 200,
  /** Any other parameter value: a name, folder id, tag or cursor. */
  valueCharacters: 1024,
};

/**
 * `dataSource` (one or more), then either `folder` (+ `after`) to list one
 * folder of one data source, or any of `title`, `tags` (comma separated) and
 * `under` to find documents. `limit` applies to both.
 */
export async function runBrowse(
  params: URLSearchParams,
): Promise<BrowseOutcome> {
  const names = [...new Set(params.getAll("dataSource"))];
  if (names.length === 0 || names.length > limits.dataSources) {
    return {
      kind: "invalid",
      reason: `dataSource must name 1 to ${limits.dataSources} data sources`,
    };
  }
  const limitParam = params.get("limit");
  const limit = limitParam === null ? defaultBrowseLimit : Number(limitParam);
  if (!Number.isInteger(limit) || limit < 1 || limit > maxBrowseLimit) {
    return {
      kind: "invalid",
      reason: `limit must be a whole number from 1 to ${maxBrowseLimit}`,
    };
  }
  const title = params.get("title") ?? undefined;
  const tagsParam = params.get("tags");
  const tags =
    tagsParam === null ? undefined : tagsParam.split(",").filter(Boolean);
  const under = params.get("under") ?? undefined;
  const folder = params.get("folder") ?? undefined;
  const after = params.get("after") ?? undefined;
  const finding =
    title !== undefined || tags !== undefined || under !== undefined;

  const values = [...names, folder, after, under, ...(tags ?? [])];
  if (
    values.some(
      (value) => value !== undefined && value.length > limits.valueCharacters,
    )
  ) {
    return {
      kind: "invalid",
      reason: `parameter values hold at most ${limits.valueCharacters} characters`,
    };
  }
  for (const [name, value] of [
    ["folder", folder],
    ["under", under],
  ] as const) {
    if (value !== undefined && !/^[^/].*\/$/.test(value)) {
      return {
        kind: "invalid",
        reason: `${name} must be a folder id: a path ending in "/", e.g. runbooks/`,
      };
    }
  }
  if (tags?.length === 0) {
    return { kind: "invalid", reason: "tags must name at least one tag" };
  }
  if (title && title.length > limits.titleCharacters) {
    return {
      kind: "invalid",
      reason: `title must be at most ${limits.titleCharacters} characters`,
    };
  }
  if (tags && tags.length > limits.tags) {
    return {
      kind: "invalid",
      reason: `tags holds at most ${limits.tags} values`,
    };
  }
  if (finding && (folder !== undefined || after !== undefined)) {
    return {
      kind: "invalid",
      reason: "use folder/after to list, or title/tags/under to find, not both",
    };
  }
  if (!finding && names.length !== 1) {
    return { kind: "invalid", reason: "listing a folder takes one dataSource" };
  }

  const found = await Promise.all(
    names.map(async (name) => ({
      name,
      dataSource: await findDataSource(name),
    })),
  );
  const missing = found.filter((entry) => !entry.dataSource);
  if (missing.length > 0) {
    return { kind: "unknown-data-sources", names: missing.map((e) => e.name) };
  }
  const dataSources: DataSource[] = found.flatMap((entry) =>
    entry.dataSource ? [entry.dataSource] : [],
  );
  const view = viewFor(dataSources);

  if (finding) {
    const documents = await findDocuments({
      dataSources,
      title,
      tags,
      under,
      limit,
    });
    return { kind: "found", documents: documents.map(view) };
  }
  const listing = await listFolder({
    dataSource: dataSources[0],
    folder,
    limit,
    after,
  });
  return {
    kind: "folder",
    folders: listing.folders,
    documents: listing.documents.map(view),
    nextAfter: listing.nextAfter,
  };
}

function viewFor(dataSources: DataSource[]) {
  const names = new Map(dataSources.map((d) => [d.id, d.name]));
  return (revision: DocumentRevision): BrowseDocument => ({
    dataSource: names.get(revision.dataSourceId) ?? "",
    documentId: revision.documentId,
    revisionId: revision.id,
    title: revision.title,
    mimeType: revision.mimeType,
    tags: revision.tags,
    parents: revision.parents,
    sourceUpdatedAt: revision.sourceUpdatedAt,
    textSize: revision.textSize,
    chunkCount: revision.chunkCount,
  });
}
