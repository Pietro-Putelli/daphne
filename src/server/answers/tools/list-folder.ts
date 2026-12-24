import { listFolder, type DataSource } from "@/server/documents";
import { formatId, parseFolderId } from "../ids";
import { documentLine, fitLines } from "./format";
import { isInvalid, readInputObject, readText, type Invalid } from "./input";
import type { AnswerTool, ToolContext, ToolResult } from "./types";

const documentsPerPage = 20;
const maxFolders = 200;

export const listFolderTool: AnswerTool = {
  definition: {
    name: "list_folder",
    description:
      "List what a folder holds: its subfolders, then its documents, " +
      `${documentsPerPage} at a time. Without a folder, lists the data sources.`,
    inputSchema: {
      type: "object",
      properties: {
        folder: {
          type: "string",
          description:
            'A folder or data source root, e.g. "handbook/travel/" or "handbook/".',
        },
        after: {
          type: "string",
          description: "Continue a listing: the value its last line gave.",
        },
      },
    },
  },
  run: listFolderLines,
};

async function listFolderLines(
  input: unknown,
  context: ToolContext,
): Promise<ToolResult> {
  const parsed = parseListInput(input, context.dataSources);
  if (isInvalid(parsed)) return { ok: false, output: parsed.invalid };

  if (!parsed.folder) {
    const roots = context.dataSources.map((d) => formatId(d, ""));
    return { ok: true, output: ["Folders:", ...roots.toSorted()].join("\n") };
  }

  const { dataSource, path } = parsed.folder;
  const listing = await listFolder({
    dataSource,
    folder: path === "" ? undefined : path,
    limit: documentsPerPage,
    after: parsed.after,
  });
  // Folders are derived from the documents below them, so an empty folder
  // can't exist: only a data source root can be empty.
  if (listing.folders.length === 0 && listing.documents.length === 0) {
    const id = formatId(dataSource, path);
    if (parsed.after)
      return { ok: true, output: `No more documents in ${id}.` };
    if (path === "") return { ok: true, output: `${id} holds no documents.` };
    return { ok: false, output: `No folder ${id}.` };
  }

  return { ok: true, output: layOutListing(dataSource, path, listing) };
}

/**
 * Folders first, at most `maxFolders`, then the page of documents, all within
 * the output cap. Documents that don't fit move to the next page; folders
 * that don't fit are counted, since a folder listing has no second page.
 */
function layOutListing(
  dataSource: DataSource,
  path: string,
  listing: Awaited<ReturnType<typeof listFolder>>,
): string {
  const folders = listing.folders.map((folder) => formatId(dataSource, folder));
  const documents = listing.documents.map((revision) =>
    documentLine(dataSource, revision),
  );

  const lines = [
    ...(folders.length > 0
      ? ["Folders:", ...folders.slice(0, maxFolders)]
      : []),
    ...(documents.length > 0 ? ["Documents:", ...documents] : []),
  ];
  const firstDocumentLine = lines.length - documents.length;

  const { text } = fitLines(lines, (shown) => {
    const shownDocuments = Math.max(0, shown - firstDocumentLine);
    const shownFolders = Math.max(
      0,
      Math.min(folders.length, maxFolders, shown - 1),
    );
    const notes = [];

    if (shownFolders < folders.length) {
      notes.push(
        `[${folders.length - shownFolders} more folders not shown; use find_documents with under to narrow.]`,
      );
    }

    // More documents: the next page, or the ones cut here to fit.
    const lastShown = listing.documents[shownDocuments - 1];
    const hasMore =
      shownDocuments < documents.length || listing.nextAfter !== null;
    if (hasMore && lastShown) {
      notes.push(`[More: call again with after="${lastShown.documentId}"]`);
    }

    // The folders filled the output: no document fit, so there is no
    // position to continue from.
    if (documents.length > 0 && !lastShown) {
      const id = formatId(dataSource, path);
      notes.push(
        `[Documents not shown; list them with find_documents with under="${id}".]`,
      );
    }

    return notes.length > 0 ? notes.join("\n") : null;
  });

  return text;
}

type ListInput = {
  folder?: { dataSource: DataSource; path: string };
  after?: string;
};

function parseListInput(
  input: unknown,
  scope: DataSource[],
): ListInput | Invalid {
  const object = readInputObject(input);
  if (isInvalid(object)) return object;

  const after = readText(object, "after", { maxLength: 1_000 });
  if (isInvalid(after)) return after;

  const folderId = readText(object, "folder", { maxLength: 1_000 });
  if (isInvalid(folderId)) return folderId;
  if (folderId === undefined) return { after };

  const folder = parseFolderId(folderId, scope);
  if ("invalid" in folder) return folder;

  return { folder, after };
}
