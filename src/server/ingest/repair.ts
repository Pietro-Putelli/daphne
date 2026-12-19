import {
  countChunksByDocument,
  deleteChunkPoints,
  findDataSource,
  findLatestRevision,
  listDataSources,
  listLatestRevisions,
  type DataSource,
} from "@/server/documents";
import {
  reingestDocument,
  settleAbandonedAttempts,
  type IngestEvent,
} from "./run";

// Repairs that compare Qdrant with Postgres, which wins: chunks without a
// latest revision are orphans, and a revision whose chunk count differs from
// Qdrant's is written again from the bucket. Ingest prevents most of these;
// they come from crashes between stores, or from a write that died after
// its chunks and before its row.
//
// Run them with no ingest running. A document being written has chunks
// before its row, and would look like an orphan; and reconcile re-ingesting
// a document while ingest writes it makes two writers, which the
// one-latest-revision index can refuse. Nothing enforces this in v1.
//
// A document whose re-ingest fails (not parsed, too large, gone from the
// bucket) keeps its wrong count, and every reconcile reports it again until
// ingest or a fix resolves it.

export type ReconcileReport = {
  dataSource: string;
  /** Documents whose chunks had no latest revision, now deleted. */
  orphansDeleted: string[];
  /** Documents whose chunk count was wrong, and what re-ingesting did. */
  rewritten: IngestEvent[];
};

/**
 * Deletes orphaned chunks and rewrites documents whose chunk count in Qdrant
 * differs from their latest revision's, in one data source or all of them.
 * Safe to run again: a clean data source is left untouched.
 */
export async function reconcile({
  dataSourceName,
}: {
  dataSourceName?: string;
}): Promise<ReconcileReport[]> {
  const reports: ReconcileReport[] = [];
  for (const dataSource of await dataSourcesIn(dataSourceName)) {
    const [counts, revisions] = await Promise.all([
      countChunksByDocument(dataSource),
      listLatestRevisions(dataSource.id),
    ]);
    const latest = new Map(
      revisions.map((revision) => [revision.documentId, revision]),
    );
    const report: ReconcileReport = {
      dataSource: dataSource.name,
      orphansDeleted: [],
      rewritten: [],
    };

    for (const documentId of counts.keys()) {
      if (latest.has(documentId)) continue;

      // Checked again right before deleting, as a document may have been
      // recorded since the listing.
      const current = await findLatestRevision({
        dataSourceId: dataSource.id,
        documentId,
      });
      if (current) continue;

      await deleteChunkPoints({ dataSource, filter: { documentId } });
      report.orphansDeleted.push(documentId);
    }

    for (const revision of latest.values()) {
      if ((counts.get(revision.documentId) ?? 0) === revision.chunkCount) {
        continue;
      }

      report.rewritten.push(
        await reingestDocument({ dataSource, documentId: revision.documentId }),
      );
    }

    reports.push(report);
  }

  await settleAbandonedAttempts();
  return reports;
}

export type DataSourceStats = {
  dataSource: string;
  documents: number;
  /** The sum of the latest revisions' chunk counts. */
  chunksInPostgres: number;
  /** Points in Qdrant, orphans included. */
  chunksInQdrant: number;
  /**
   * Documents whose counts differ between the stores, orphans included:
   * what `reconcile` would act on. Counted per document, so a missing chunk
   * in one and an extra one in another don't cancel out.
   */
  documentsOutOfStep: number;
};

/** Documents and chunks per data source, from both stores. */
export async function collectStats({
  dataSourceName,
}: { dataSourceName?: string } = {}): Promise<DataSourceStats[]> {
  const stats: DataSourceStats[] = [];
  for (const dataSource of await dataSourcesIn(dataSourceName)) {
    const [revisions, counts] = await Promise.all([
      listLatestRevisions(dataSource.id),
      countChunksByDocument(dataSource),
    ]);
    const expected = new Map(
      revisions.map((r) => [r.documentId, r.chunkCount]),
    );
    const documentIds = new Set([...expected.keys(), ...counts.keys()]);

    stats.push({
      dataSource: dataSource.name,
      documents: revisions.length,
      chunksInPostgres: revisions.reduce((sum, r) => sum + r.chunkCount, 0),
      chunksInQdrant: [...counts.values()].reduce((sum, n) => sum + n, 0),
      documentsOutOfStep: [...documentIds].filter(
        (id) => (expected.get(id) ?? 0) !== (counts.get(id) ?? 0),
      ).length,
    });
  }

  return stats;
}

async function dataSourcesIn(name: string | undefined): Promise<DataSource[]> {
  if (name === undefined) return listDataSources();
  const dataSource = await findDataSource(name);
  if (!dataSource) throw new Error(`No data source named ${name}.`);
  return [dataSource];
}
