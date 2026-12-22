// Prints what each answer in a conversation cites, with the exact text the
// model saw under each ref, for checking citations by hand:
//
//   bun run citations <uid>
import {
  citationLine,
  findConversation,
  loadCitedAnswers,
} from "@/server/answers";
import { getDb } from "@/server/db";

const uid = Bun.argv[2];
if (Bun.argv.length !== 3 || !uid) {
  console.error("Usage: bun run citations <uid>");
  process.exit(2);
}

try {
  const conversation = await findConversation(uid);
  if (!conversation) {
    console.error(`No conversation ${uid}.`);
    process.exitCode = 1;
  } else {
    for (const answer of await loadCitedAnswers(conversation.id)) {
      console.log(`## ${answer.question}\n`);
      if (answer.citations.length === 0) console.log("No citations.\n");

      for (const [index, citation] of answer.citations.entries()) {
        console.log(
          `${citationLine(index + 1, citation)} · ref ${citation.ref}`,
        );
        if (citation.text !== null) console.log(indent(citation.text));
        console.log();
      }
    }
  }
} finally {
  await getDb().close();
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n");
}
