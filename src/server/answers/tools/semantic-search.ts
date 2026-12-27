import {
  searchDocuments,
  type DataSource,
  type SearchHit,
} from "@/server/documents";
import { queryTokensError, searchLimits } from "@/server/retrieval";
import { refsExhausted } from "../citations";
import { parseId } from "../ids";
import { documentOpenTag, escapeDocumentText, joinLines } from "./format";
import {
  isInvalid,
  readDay,
  readInputObject,
  readText,
  type Invalid,
} from "./input";
import {
  getTagHints,
  nothingFound,
  readScope,
  tagsProperty,
  type SearchScope,
} from "./tag-filter";
import type { AnswerTool, ToolContext, ToolResult, ToolSource } from "./types";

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
        tags: tagsProperty,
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

type SearchInput = SearchScope & { query: string; updatedAfter?: Date };

/**
 * An empty search after a day could pass for proof that nothing changed since,
 * but files imported together share one updated date, however old their text.
 */
const emptyAfterDayNote =
  "[Only documents updated after that day were searched. The updated date is when a file last changed, and a newer text can have an older one, so this does not show that nothing changed.]";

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

  const { query, dataSources, under, tags, updatedAfter } = parsed;
  const hints = await getTagHints({ dataSources, under, tags });

  const hits = await searchDocuments({
    query,
    dataSources,
    topK: context.searchTopK,
    filter: {
      ...(under !== undefined && { parents: { in: [under] } }),
      ...(tags !== undefined && { tags: { in: tags } }),
      // From the next day on: results show only the day, so a document's own
      // date must leave it out, whatever its time.
      ...(updatedAfter !== undefined && {
        sourceUpdatedAt: { gte: new Date(updatedAfter.getTime() + dayMs) },
      }),
    },
  });
  if (hits.length === 0) {
    const output = joinLines(
      nothingFound("chunks", tags),
      updatedAfter ? emptyAfterDayNote : null,
      hints,
    );
    return { ok: true, output };
  }

  const blocks = groupByDocument(hits).map((document, i) =>
    documentBlock(document, context.refs[i], dataSources),
  );
  const results = blocks.map((block) => block.output).join("\n\n");
  return {
    ok: true,
    output: joinLines(results, hints),
    sources: blocks.map((block) => block.source),
  };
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
  dataSources: DataSource[],
): SearchInput | Invalid {
  const object = readInputObject(input);
  if (isInvalid(object)) return object;

  const query = readText(object, "query", {
    maxLength: searchLimits.queryCharacters,
  });
  if (isInvalid(query)) return query;
  if (query === undefined) return { invalid: "query is required." };

  const updatedAfter = readDay(object, "updatedAfter");
  if (isInvalid(updatedAfter)) return updatedAfter;

  const scope = readScope(object, dataSources, parseId);
  return isInvalid(scope) ? scope : { ...scope, query, updatedAfter };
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
