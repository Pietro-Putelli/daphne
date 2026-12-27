import {
  searchDocuments,
  type DataSource,
  type SearchFilter,
  type SearchHit,
} from "@/server/documents";
import { queryTokensError, searchLimits } from "@/server/retrieval";
import { refsExhausted } from "../citations";
import { parseId } from "../ids";
import { documentOpenTag, escapeDocumentText } from "./format";
import {
  isInvalid,
  readDay,
  readInputObject,
  readText,
  readTextList,
  type Invalid,
} from "./input";
import type { AnswerTool, ToolContext, ToolResult, ToolSource } from "./types";

const maxTags = 20;
const dayMs = 24 * 60 * 60 * 1_000;

export const semanticSearchTool: AnswerTool = {
  definition: {
    name: "semantic_search",
    description:
      "Search the documents by meaning. Returns the closest chunks, " +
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
            'Only search inside this data source, folder or document id, e.g. "handbook/", "handbook/travel/" or "handbook/travel/expenses.md".',
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Only search documents with at least one of these tags.",
        },
        updatedAfter: {
          type: "string",
          description:
            "Only search documents whose updated date is after this day, as YYYY-MM-DD. Pass the updated date of a document you found to look for a later one that changed what it says.",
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
  // One ref per block, and there are at most searchTopK blocks.
  if (context.refs.length < context.searchTopK) {
    return { ok: false, output: refsExhausted };
  }

  const hits = await searchDocuments({
    query: parsed.query,
    dataSources: parsed.dataSources,
    topK: context.searchTopK,
    filter: parsed.filter,
  });
  if (hits.length === 0) {
    return { ok: true, output: noMatches(parsed.filter) };
  }

  const blocks = groupByDocument(hits).map((document, i) =>
    documentBlock(document, context.refs[i], parsed.dataSources),
  );
  return {
    ok: true,
    output: blocks.map((block) => block.output).join("\n\n"),
    sources: blocks.map((block) => block.source),
  };
}

/**
 * An empty search after a day could pass for proof that nothing changed since,
 * but files imported together share one updated date, however old their text.
 */
function noMatches(filter: SearchFilter): string {
  return filter.sourceUpdatedAt
    ? "No matching chunks in documents updated after that day. The updated date is when a file last changed, and a newer text can have an older one, so this does not show that nothing changed."
    : "No matching chunks.";
}

/**
 * `under` narrows the scope to one data source: "eh/" searches all of it,
 * and a folder or document id adds a `parents` filter. A chunk's `parents`
 * start with its document id, then each folder above it, so one filter serves
 * both: "eh/runbooks/" keeps that folder's chunks, and
 * "eh/runbooks/failover.md" only that document's, to find the right part of
 * a long document when grep has no word to match. Those ids carry no data
 * source name in Qdrant, so the data source must be narrowed too.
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

  const updatedAfter = readDay(object, "updatedAfter");
  if (isInvalid(updatedAfter)) return updatedAfter;

  // From the next day on: results show only the day, so a document's own date
  // must leave it out, whatever its time.
  if (updatedAfter) {
    filter.sourceUpdatedAt = { gte: new Date(updatedAfter.getTime() + dayMs) };
  }

  const under = readText(object, "under", { maxLength: 1_000 });
  if (isInvalid(under)) return under;
  if (under === undefined) return { query, dataSources: scope, filter };

  const scoped = parseId(under, scope);
  if ("invalid" in scoped) return scoped;
  if (scoped.path !== "") filter.parents = { in: [scoped.path] };

  return { query, dataSources: [scoped.dataSource], filter };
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
 * does; "[…]" marks text left out between two chunks. Tagged with `ref`,
 * and returned with the source that ref points to.
 */
function documentBlock(
  { first, chunks }: DocumentHits,
  ref: string,
  dataSources: DataSource[],
): { output: string; source: ToolSource } {
  const dataSource = dataSources.find(({ name }) => name === first.dataSource);
  if (!dataSource) {
    throw new Error(`A hit from ${first.dataSource}, outside the search.`);
  }

  const openTag = documentOpenTag({
    ref,
    id: `${first.dataSource}/${first.documentId}`,
    title: first.title,
    sourceUpdatedAt: first.sourceUpdatedAt,
    tags: first.tags,
  });

  const ordered = chunks.toSorted((a, b) => a.chunkIndex - b.chunkIndex);
  const parts = ordered.flatMap((chunk, i) => {
    const isAdjacent =
      i === 0 || chunk.chunkIndex === ordered[i - 1].chunkIndex + 1;
    return isAdjacent ? [chunk.text.trim()] : ["[…]", chunk.text.trim()];
  });

  const text = escapeDocumentText(parts.join("\n\n"));
  return {
    output: `${openTag}\n${text}\n</document>`,
    source: {
      ref,
      dataSourceId: dataSource.id,
      documentId: first.documentId,
      revisionId: first.revisionId,
      title: first.title,
      text,
    },
  };
}
