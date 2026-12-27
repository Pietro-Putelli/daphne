import {
  findTags,
  listTagKeys,
  type DataSource,
  type TagKeyCount,
} from "@/server/documents";
import { parseFolderId } from "../ids";
import { fitLines, joinLines, quotedTag, tagCountText } from "./format";
import { isInvalid, readInputObject, readText, type Invalid } from "./input";
import {
  getTagHints,
  readScope,
  tagsProperty,
  type SearchScope,
} from "./tag-filter";
import type { AnswerTool, ToolContext, ToolResult } from "./types";

const maxLines = 50;

export const findTagsTool: AnswerTool = {
  definition: {
    name: "find_tags",
    description:
      "Find out which tags exist, to filter semantic_search or " +
      "find_documents by them. Call it before you use a tag that no result " +
      "has shown you, and whenever the question limits documents to a group, " +
      "such as a status, a customer, a person or a team. With a query, " +
      "returns the tags spelled like it, each with its number of documents. " +
      "It compares letters, not meaning, so try other words too. Without a " +
      "query, returns the kinds of tags.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "A name, a word or a kind of tag, in any case; close spellings match too. A kind returns its tags, the most used first. Labels have no kind: look for a word in them.",
        },
        under: {
          type: "string",
          description:
            'Only tags of documents below this folder or data source, e.g. "handbook/travel/" or "handbook/".',
        },
        tags: {
          ...tagsProperty,
          description: `Only tags of documents with these tags too. ${tagsProperty.description}`,
        },
      },
    },
  },
  run: findTagLines,
};

type TagsInput = SearchScope & { query?: string };

async function findTagLines(
  input: unknown,
  context: ToolContext,
): Promise<ToolResult> {
  const parsed = parseTagsInput(input, context.dataSources);
  if (isInvalid(parsed)) return { ok: false, output: parsed.invalid };

  const { query, ...scope } = parsed;
  const { refusal, note } = await getTagHints(scope);
  if (refusal) return { ok: true, output: refusal };

  const { lines, footer } =
    query === undefined
      ? await listKinds(scope)
      : await listMatches({ ...scope, query });
  const { text } = fitLines(lines, (shown) => joinLines(footer(shown), note));
  return { ok: true, output: text };
}

type Listing = {
  lines: string[];
  /** What to say after the first `shown` lines, also when there are none. */
  footer: (shown: number) => string | null;
};

async function listMatches({
  query,
  ...scope
}: SearchScope & { query: string }): Promise<Listing> {
  const { tags, total } = await findTags({ ...scope, query, limit: maxLines });
  if (total === 0) {
    const isNarrowed = scope.under !== undefined || scope.tags !== undefined;
    const nothing = joinLines(
      `No tag here is spelled like ${quotedTag(query)}. Call find_tags without a query to see the kinds of tags.`,
      isNarrowed ? "Or try again without under or tags." : null,
    );
    return { lines: [], footer: () => nothing };
  }

  return {
    lines: tags.map(tagCountText),
    footer: (shown) =>
      shown < total
        ? `[Showing ${shown} of ${total} tags; narrow with query, under or tags.]`
        : null,
  };
}

async function listKinds(scope: SearchScope): Promise<Listing> {
  const keys = await listTagKeys(scope);
  if (keys.length === 0) {
    return { lines: [], footer: () => "No document here has tags." };
  }

  return {
    lines: keys.slice(0, maxLines).map(kindLine),
    footer: (shown) =>
      shown < keys.length
        ? `[Showing ${shown} of ${keys.length} kinds of tags; narrow with under or tags, or give a query.]`
        : null,
  };
}

/** `"customer": 363 tags, 448 documents, e.g. "customer:BrightCart"`. */
function kindLine({ key, tags, documents, example }: TagKeyCount): string {
  const name = key === null ? "labels, which have no kind" : quotedTag(key);
  const counts = `${counted(tags, "tag")}, ${counted(documents, "document")}`;
  return `${name}: ${counts}, e.g. ${quotedTag(example)}`;
}

function counted(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function parseTagsInput(
  input: unknown,
  dataSources: DataSource[],
): TagsInput | Invalid {
  const object = readInputObject(input);
  if (isInvalid(object)) return object;

  const query = readText(object, "query", { maxLength: 200 });
  if (isInvalid(query)) return query;

  const scope = readScope(object, dataSources, parseFolderId);
  return isInvalid(scope) ? scope : { ...scope, query };
}
