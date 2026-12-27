import { findDocuments, type DataSource } from "@/server/documents";
import { parseFolderId } from "../ids";
import { documentLine, fitLines, joinLines } from "./format";
import {
  isInvalid,
  readInputObject,
  readInteger,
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
import type { AnswerTool, ToolContext, ToolResult } from "./types";

const defaultLimit = 20;
const maxLimit = 50;

export const findDocumentsTool: AnswerTool = {
  definition: {
    name: "find_documents",
    description:
      "Look documents up by title, folder or tags. Returns one line per " +
      "document: its id, title, last update and tags. Titles are not " +
      "evidence: read or search a document before relying on it.",
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description:
            "Part of the title, any case; close spellings match too.",
        },
        under: {
          type: "string",
          description:
            'Only documents below this folder or data source, e.g. "handbook/travel/" or "handbook/".',
        },
        tags: tagsProperty,
        limit: {
          type: "integer",
          description: `How many documents to return, 1 to ${maxLimit} (default ${defaultLimit}).`,
        },
        offset: {
          type: "integer",
          description:
            "How many matching documents to skip (default 0). When more documents match, the footer says how many in all and gives the next offset.",
        },
      },
    },
  },
  run: findDocumentLines,
};

type FindInput = SearchScope & {
  title?: string;
  limit: number;
  offset: number;
};

async function findDocumentLines(
  input: unknown,
  context: ToolContext,
): Promise<ToolResult> {
  const parsed = parseFindInput(input, context.dataSources);
  if (isInvalid(parsed)) {
    return { ok: false, output: parsed.invalid };
  }

  const { dataSources, under, tags, offset } = parsed;
  const { documents, total } = await findDocuments(parsed);
  if (documents.length === 0 && offset > 0) {
    return {
      ok: false,
      output: `offset ${offset} is past the last matching document.`,
    };
  }

  const hints = await getTagHints({ dataSources, under, tags });
  if (documents.length === 0) {
    return {
      ok: true,
      output: joinLines(nothingFound("documents", tags), hints),
    };
  }

  const dataSourceById = new Map(dataSources.map((d) => [d.id, d]));
  const lines = documents.flatMap((revision) => {
    const dataSource = dataSourceById.get(revision.dataSourceId);
    return dataSource ? [documentLine(dataSource, revision)] : [];
  });

  // More documents: past the limit, or cut here to fit.
  const { text } = fitLines(lines, (shown) => {
    const end = offset + shown;
    return joinLines(
      end < total
        ? `[Documents ${offset + 1}–${end} of ${total}. Continue with offset ${end}, or narrow with title, under or tags.]`
        : null,
      hints,
    );
  });

  return { ok: true, output: text };
}

function parseFindInput(
  input: unknown,
  dataSources: DataSource[],
): FindInput | Invalid {
  const object = readInputObject(input);
  if (isInvalid(object)) {
    return object;
  }

  const title = readText(object, "title", { maxLength: 200 });
  if (isInvalid(title)) {
    return title;
  }

  const limit = readInteger(object, "limit", { min: 1, max: maxLimit });
  if (isInvalid(limit)) {
    return limit;
  }

  const offset = readInteger(object, "offset", {
    min: 0,
    max: Number.MAX_SAFE_INTEGER,
  });
  if (isInvalid(offset)) {
    return offset;
  }

  const scope = readScope(object, dataSources, parseFolderId);
  if (isInvalid(scope)) {
    return scope;
  }

  return {
    ...scope,
    title,
    limit: limit ?? defaultLimit,
    offset: offset ?? 0,
  };
}
