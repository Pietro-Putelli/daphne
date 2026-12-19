import { describe, expect, test } from "bun:test";
import { isValidDocumentId } from "@/server/documents";

describe("isValidDocumentId", () => {
  test("a file path relative to the data source folder is a document id", () => {
    for (const documentId of [
      "README.md",
      "runbooks/incidents/database-failover.md",
      "notes/.v2.md",
      "a b/ü.txt",
    ]) {
      expect(isValidDocumentId(documentId)).toBe(true);
    }
  });

  test("empty, dot and dot-dot segments and outer slashes are refused", () => {
    for (const documentId of [
      "",
      "/README.md",
      "runbooks/",
      "runbooks//a.md",
      "./a.md",
      "runbooks/../secrets.md",
      "..",
    ]) {
      expect(isValidDocumentId(documentId)).toBe(false);
    }
  });
});
