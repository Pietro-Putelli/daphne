import { formatId } from "../ids";
import { findSource } from "../sources";
import { documentOpenTag } from "./format";
import { isInvalid, readInputObject, readText, type Invalid } from "./input";
import type { AnswerTool, ToolContext, ToolResult } from "./types";

const maxRefCharacters = 10;

export const openRefTool: AnswerTool = {
  definition: {
    name: "open_ref",
    description:
      "Get back the text of a ref from earlier in this conversation, " +
      "exactly as it was shown, after its result was removed. Returns one " +
      "document block under the same ref.",
    inputSchema: {
      type: "object",
      properties: {
        ref: {
          type: "string",
          description: 'The ref to reopen, e.g. "k3x".',
        },
      },
      required: ["ref"],
    },
  },
  run: openRef,
};

/**
 * Reads the text saved when the ref was first shown, never the document as it
 * is now: an answer that cites the ref points to that saved text. Whole, with
 * no cap, because the model already received it whole once.
 */
async function openRef(
  input: unknown,
  context: ToolContext,
): Promise<ToolResult> {
  const ref = parseRef(input);
  if (isInvalid(ref)) return { ok: false, output: ref.invalid };

  const notFound = {
    ok: false,
    output: `No ref "${ref}" in this conversation.`,
  };
  if (context.conversationId === null) return notFound;

  const source = await findSource({
    conversationId: context.conversationId,
    messageId: context.messageId,
    ref,
  });
  const dataSource = context.dataSources.find(
    ({ id }) => id === source?.dataSourceId,
  );
  if (!source || !dataSource) return notFound;

  const openTag = documentOpenTag({
    ref,
    id: formatId(dataSource, source.documentId),
    title: source.title,
    sourceUpdatedAt: source.sourceUpdatedAt,
    tags: source.tags,
  });
  // As in the tools that first showed it: a text ending at a line break
  // already ends with its "\n".
  const close = source.text.endsWith("\n") ? "</document>" : "\n</document>";

  // No `sources`: the ref keeps the one it has.
  return { ok: true, output: `${openTag}\n${source.text}${close}` };
}

function parseRef(input: unknown): string | Invalid {
  const object = readInputObject(input);
  if (isInvalid(object)) return object;

  const ref = readText(object, "ref", { maxLength: maxRefCharacters });
  return ref ?? { invalid: "ref is required." };
}
