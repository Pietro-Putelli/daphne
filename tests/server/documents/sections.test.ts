import { expect, test } from "bun:test";
import { renderDocumentTree, type Section } from "@/server/documents";

// The title section starts every chunk, so it is part of every chunk's hash:
// any change to this text re-embeds every document.
test("the title section holds the title and author, each on one line", () => {
  const content: Section = { prefix: null, content: "Text.\n", sections: [] };

  expect(
    renderDocumentTree({
      title: "  Postgres\n failover  ",
      author: "Platform\tteam",
      createdAt: null,
      content,
    }),
  ).toEqual({
    prefix: "$title: Postgres failover\n$author: Platform team\n",
    content: null,
    sections: [content],
  });
  expect(
    renderDocumentTree({
      title: "Guide",
      author: null,
      createdAt: null,
      content,
    }).prefix,
  ).toBe("$title: Guide\n");
});
