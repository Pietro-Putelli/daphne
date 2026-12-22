import { getDb, parseInteger } from "@/server/db";
import type { ConversationId } from "./conversations";

// What citation refs point to: the `sources` saved with each tool result,
// and the refs each answer cites.

/**
 * Refs already handed out in the conversation: the sum of `refs_allocated`
 * over all its tool calls, whatever their answer's status. The next call's
 * refs start here, so no ref is ever given twice in a conversation.
 */
export async function allocatedRefCount(
  conversationId: ConversationId,
): Promise<number> {
  const [row] = await getDb()`
    SELECT COALESCE(SUM(tool_calls.refs_allocated), 0)::integer AS count
    FROM tool_calls
    JOIN messages ON messages.id = tool_calls.message_id
    WHERE messages.conversation_id = ${conversationId}
  `;
  return parseInteger(row.count);
}
