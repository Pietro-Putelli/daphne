// Daphne's core: the data sources and document revisions behind ingestion and
// search. Code outside this folder imports from here, never from a file
// inside it.
export {
  createDataSource,
  findDataSource,
  type DataSource,
  type DataSourceId,
} from "./data-sources";
export {
  findLatestRevision,
  listLatestRevisions,
  recordRevision,
  type DocumentRevision,
  type DocumentRevisionId,
  type DocumentRevisionStatus,
  type NewDocumentRevision,
} from "./documents";
export { renderDocumentTree, sectionText, type Section } from "./sections";
