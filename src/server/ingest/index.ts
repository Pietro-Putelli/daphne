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
  runIngest,
  type IngestEvent,
  type IngestOutcome,
  type IngestReport,
} from "./run";
