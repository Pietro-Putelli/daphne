import {
  searchDocuments,
  type DataSource,
  type SearchFilter,
  type SearchHit,
} from "@/server/documents";
import { queryTokensError, searchLimits } from "@/server/retrieval";
import { parseFolderId } from "../ids";
import { escapeAttribute, formatDay } from "./format";
import {
  isInvalid,
  readInputObject,
  readText,
  readTextList,
  type Invalid,
} from "./input";
import type { AnswerTool, ToolContext, ToolResult } from "./types";

const maxTags = 20;

export const semanticSearchTool: AnswerTool = {
  definition: {
    name: "semantic_search",
    description:
      "Search the team's documents by meaning. Returns the closest chunks, " +
      "grouped by document, best document first. Write a full-sentence query " +
      "with the words the documents would use.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "What to look for, as a full sentence.",
        },
        under: {
          type: "string",
          description:
            'Only search below this folder or data source, e.g. "ops/runbooks/" or "ops/".',
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Only search documents with at least one of these tags.",
        },
      },
      required: ["query"],
    },
  },
  run: searchChunks,
};

type SearchInput = {
  query: string;
  dataSources: DataSource[];
  filter: SearchFilter;
};

async function searchChunks(
  input: unknown,
  context: ToolContext,
): Promise<ToolResult> {
  const parsed = parseSearchInput(input, context.dataSources);
  if (isInvalid(parsed)) return { ok: false, output: parsed.invalid };

  const tooLong = queryTokensError(parsed.query, parsed.dataSources);
  if (tooLong) return { ok: false, output: `${tooLong}.` };

  const hits = await searchDocuments({
    query: parsed.query,
    dataSources: parsed.dataSources,
    topK: context.searchTopK,
    filter: parsed.filter,
  });
  if (hits.length === 0) return { ok: true, output: "No matching chunks." };

  return {
    ok: true,
    output: groupByDocument(hits).map(documentBlock).join("\n\n"),
  };
}

/**
 * `under` narrows the scope to one data source: "eh/" searches all of it, and
 * "eh/runbooks/" adds a folder filter. Folder ids in Qdrant carry no data
 * source name, so the folder filter alone would match `runbooks/` in every
 * data source: the data source must be narrowed too.
 */
function parseSearchInput(
  input: unknown,
  scope: DataSource[],
): SearchInput | Invalid {
  const object = readInputObject(input);
  if (isInvalid(object)) return object;

  const query = readText(object, "query", {
    maxLength: searchLimits.queryCharacters,
  });
  if (isInvalid(query)) return query;
  if (query === undefined) return { invalid: "query is required." };

  const tags = readTextList(object, "tags", {
    maxItems: maxTags,
    maxLength: 200,
  });
  if (isInvalid(tags)) return tags;

  // An empty list would match nothing; the model means "no tag filter".
  const filter: SearchFilter = tags?.length ? { tags: { in: tags } } : {};

  const under = readText(object, "under", { maxLength: 1_000 });
  if (isInvalid(under)) return under;
  if (under === undefined) return { query, dataSources: scope, filter };

  const folder = parseFolderId(under, scope);
  if ("invalid" in folder) return folder;
  if (folder.path !== "") filter.parents = { in: [folder.path] };

  return { query, dataSources: [folder.dataSource], filter };
}

type DocumentHits = { first: SearchHit; chunks: SearchHit[] };

/** One entry per document, in order of its best chunk. */
function groupByDocument(hits: SearchHit[]): DocumentHits[] {
  const documents = new Map<string, DocumentHits>();
  for (const hit of hits) {
    const key = `${hit.dataSource}/${hit.documentId}`;
    const document = documents.get(key);
    if (document) document.chunks.push(hit);
    else documents.set(key, { first: hit, chunks: [hit] });
  }
  return [...documents.values()];
}

/**
 * The document's chunks in document order, so they read as the document
 * does; "[…]" marks text left out between two chunks.
 */
function documentBlock({ first, chunks }: DocumentHits): string {
  const attributes = [
    `id="${escapeAttribute(`${first.dataSource}/${first.documentId}`)}"`,
    `title="${escapeAttribute(first.title)}"`,
    `updated="${formatDay(first.sourceUpdatedAt)}"`,
  ];
  if (first.tags.length > 0) {
    attributes.push(`tags="${escapeAttribute(first.tags.join(", "))}"`);
  }

  const ordered = chunks.toSorted((a, b) => a.chunkIndex - b.chunkIndex);
  const parts = ordered.flatMap((chunk, i) => {
    const isAdjacent =
      i === 0 || chunk.chunkIndex === ordered[i - 1].chunkIndex + 1;
    return isAdjacent ? [chunk.text.trim()] : ["[…]", chunk.text.trim()];
  });

  return `<document ${attributes.join(" ")}>\n${parts.join("\n\n")}\n</document>`;
}
