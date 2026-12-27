// Ingestion: turning files from the source bucket into documents for the documents module.
// Code outside this folder imports from here, never from a file inside it.
export {
  parseDocument,
  parseFile,
  parseProblem,
  type ParsedDocument,
  type ParseResult,
} from "./parse";
export { type AppRecord } from "./record";
export { collectStats, reconcile } from "./repair";
export {
  formatIngestCounts,
  formatIngestEvent,
  runIngest,
  type IngestEvent,
  type IngestReport,
} from "./run";
