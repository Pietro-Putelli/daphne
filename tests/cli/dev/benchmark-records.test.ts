import { describe, expect, test } from "bun:test";
import { toRecord } from "../../../cli/dev/benchmark-records";

// The mapping that `bun run benchmark:seed` uses. A mistake here would leave
// every benchmark number plausible and wrong. Expected values follow the
// comments in benchmark-records.ts and the contract of `AppRecord`.

/** A ticket as the benchmark holds it, filed in the wrong folder on purpose. */
const ticket = {
  path: "jira/misc-requests/INT-4829.json",
  json: {
    dataset_doc_uuid: "dsid_1",
    project: "internal-support",
    key: "INT-4829",
    summary: "Badge readers return 500",
    status: "Waiting on Customer",
    priority: "P1",
    created_at: "2026-03-10",
    updated_at: "2026-03-11",
    reporter: "Maya Chen",
    assignee: "Liam Chen",
    customer_company: "Fjord Analytics",
    labels: ["Badge", "ci:perf"],
    components: ["readers", "proxy"],
    content_field_names: ["description", "comments", "workaround"],
    description: "Two doors fail.\n\n## Impact\n\nSplit the log at `\\n`.",
    comments: [
      "2026-03-12 11:03 - Liam O'Connor (SRE): Restarted the proxy.",
      "2026-03-11 - Ana: Same here.",
      "2026-03-11 09:40 UTC - Data (E. Morales): No other door is affected.",
      "2026-03-11 (Priya Shah, Support) — Asked the customer: is it all day?",
      "[SRE - 2026-03-11T10:05Z] Kai Morgan: Moved one reader.",
      "2026-03-11T10:20: Customer (Jordan Meyers): It works again.",
      "The reader log is attached.",
    ],
    workaround: ["Use the side door.", "Call the desk."],
  },
};

describe("toRecord", () => {
  test("a ticket keeps its project, people, dates and facts", () => {
    expect(toRecord(ticket)).toEqual({
      kind: "record",
      key: "jira/internal-support/dsid_1.record.json",
      record: {
        title: "INT-4829: Badge readers return 500",
        author: "Maya Chen",
        createdAt: "2026-03-10T00:00:00Z",
        // The last comment is newer than the ticket's own date.
        updatedAt: "2026-03-12T00:00:00Z",
        tags: [
          "status:Waiting on Customer",
          "priority:P1",
          "assignee:Liam Chen",
          "author:Maya Chen",
          "customer:Fjord Analytics",
          "Badge",
          "ci:perf",
        ],
        body: [
          "Two doors fail.\n\n## Impact\n\nSplit the log at `\\n`.",
          "# Details\n\nComponents: readers, proxy",
          "# Workaround\n\n- Use the side door.\n- Call the desk.",
        ].join("\n\n"),
        messages: [
          {
            author: "Liam O'Connor (SRE)",
            at: "2026-03-12 11:03",
            text: "Restarted the proxy.",
          },
          { author: "Ana", at: "2026-03-11", text: "Same here." },
          {
            author: "Data (E. Morales)",
            at: "2026-03-11 09:40 UTC",
            text: "No other door is affected.",
          },
          {
            author: "Priya Shah, Support",
            at: "2026-03-11",
            text: "Asked the customer: is it all day?",
          },
          {
            author: "SRE - Kai Morgan",
            at: "2026-03-11 10:05 UTC",
            text: "Moved one reader.",
          },
          {
            author: "Customer (Jordan Meyers)",
            at: "2026-03-11 10:20",
            text: "It works again.",
          },
          { author: null, at: null, text: "The reader log is attached." },
        ],
      },
    });
  });

  test("a pull request and a page keep their people, dates and folder", () => {
    const pullRequest = toRecord({
      path: "github/gateway/1.json",
      json: {
        dataset_doc_uuid: "dsid_3",
        repo: "gateway",
        pr_number: 133210,
        title: "Retry once",
        state: "merged",
        created_at: "2026-03-10",
        updated_at: "2026-03-11",
        merged_at: "2026-03-12T11:03:00Z",
        author: "Sofia Ramos",
        reviewers: ["Ethan Park", "Luca Bianchi"],
        content_field_names: ["description"],
        description: "Retries a call once.",
      },
    });
    const page = toRecord({
      // Moved on purpose: `original_location` is where it belongs.
      path: "confluence/misc/2.json",
      json: {
        dataset_doc_uuid: "dsid_4",
        original_location: "confluence/security/access/2.json",
        space: "security",
        title: "Badge policy",
        created_at: "2026-02-01",
        last_updated: "2026-02-03",
        author: "Priya Nair",
        labels: ["policy"],
        content_field_names: ["body"],
        // Line breaks written as two characters, as in some of the data.
        body: "# Summary\\n\\nOne badge each.",
      },
    });

    expect(pullRequest).toMatchObject({
      key: "github/gateway/dsid_3.record.json",
      record: {
        title: "Pull Request #133210 [gateway]: Retry once",
        author: "Sofia Ramos",
        updatedAt: "2026-03-12T11:03:00Z",
        tags: ["status:merged", "author:Sofia Ramos"],
        body: expect.stringContaining("Reviewers: Ethan Park, Luca Bianchi"),
      },
    });
    expect(page).toMatchObject({
      key: "confluence/security/access/dsid_4.record.json",
      record: {
        title: "Badge policy",
        author: "Priya Nair",
        updatedAt: "2026-02-03T00:00:00Z",
        tags: ["author:Priya Nair", "policy"],
        body: "# Summary\n\nOne badge each.",
      },
    });
  });

  test("a date it can't read is reported, not guessed", () => {
    const { path, json } = ticket;

    expect(
      toRecord({ path, json: { ...json, created_at: "next week" } }),
    ).toEqual({
      kind: "unmapped",
      field: "created_at",
      value: "next week",
    });
  });

  test("a thread starts a message only at a participant's name", () => {
    const converted = toRecord({
      path: "slack/incidents/1.json",
      json: {
        dataset_doc_uuid: "dsid_2",
        channel: "incidents",
        created_at: "2099-01-01",
        participants: ["Priya Nair (SRE)", "payments-bot"],
        content_field_names: ["thread"],
        thread:
          "Priya Nair: The proxy is down.\nNote: since 09:10.\npayments-bot (app): 40 payments failed.",
      },
    });

    expect(converted).toEqual({
      kind: "record",
      key: "slack/incidents/dsid_2.record.json",
      record: {
        title: "Thread in #incidents: The proxy is down. Note: since 09:10.",
        author: null,
        createdAt: null,
        updatedAt: null,
        tags: [],
        body: null,
        messages: [
          {
            author: "Priya Nair",
            at: null,
            text: "The proxy is down.\nNote: since 09:10.",
          },
          {
            author: "payments-bot (app)",
            at: null,
            text: "40 payments failed.",
          },
        ],
      },
    });
  });
});
