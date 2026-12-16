// Ingestion: turning files from the source bucket into documents for core.
// Code outside this folder imports from here, never from a file inside it.
export { ExtractionError, parsePdf } from "./pdf";
export {
  isPdfFileName,
  isSupportedFileName,
  parseDocument,
  type ParsedDocument,
  type ParseResult,
} from "./parse";
export {
  collectStats,
  reconcile,
  type DataSourceStats,
  type ReconcileReport,
} from "./repair";
export {
  reingestDocument,
  runIngest,
  type IngestEvent,
  type IngestOutcome,
  type IngestReport,
} from "./run";
