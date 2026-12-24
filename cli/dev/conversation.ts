// Prints the request the next question in a conversation would build on, in
// the neutral format, without asking anything:
//
//   bun run conversation <uid>
//
// `{ system, tools, messages }` as JSON. Run it before and after another
// question: the first output's messages must be an exact prefix of the
// second's, with `system` and `tools` unchanged, or replay has drifted. The
// exception is a question that cleared old results or summarized the oldest
// questions (`bun run context` lists them): it changes earlier messages once.
import {
  answerSystemPrompt,
  answerTools,
  findConversation,
  loadContext,
  loadConversationScope,
  renderMessages,
} from "@/server/answers";
import { getDb } from "@/server/db";

const uid = Bun.argv[2];
if (Bun.argv.length !== 3 || !uid) {
  console.error("Usage: bun run conversation <uid>");
  process.exit(2);
}

try {
  const conversation = await findConversation(uid);
  if (!conversation) {
    console.error(`No conversation ${uid}.`);
    process.exitCode = 1;
  } else {
    const scope = await loadConversationScope(conversation);
    const context = await loadContext(conversation.id);

    const messages = renderMessages(context, {
      dataSourceNames: scope.map((dataSource) => dataSource.name),
      forcedFinalNext: false,
    });
    const request = {
      system: answerSystemPrompt,
      tools: answerTools.map((tool) => tool.definition),
      messages,
    };
    console.log(JSON.stringify(request, null, 2));

    if (messages.length === 0 && context.edit?.summary) {
      console.error(
        `No messages: a summary replaces every question, and the next question will start with it:\n\n${context.edit.summary.text}`,
      );
    }
  }
} finally {
  await getDb().close();
}
