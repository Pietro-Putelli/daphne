// Documents: the data sources and document revisions behind ingestion and
// search, the splitter that cuts documents into chunks, the chunks' store in
// Qdrant, the writes that keep the two stores in step, and search and browse
// over them. Code outside this folder imports from here, never from a file
// inside it.
export {
  createDataSource,
  findDataSource,
  findDataSources,
  listDataSources,
  parseDataSourceId,
  updateDataSourceSettings,
  type DataSource,
  type DataSourceId,
} from "./data-sources";
export { defaultEmbeddingModel, EmbeddingError } from "./embedder";
export {
  findLatestRevision,
  isValidDocumentId,
  listLatestRevisions,
  parseDocumentRevisionId,
  recordRevision,
  type DocumentRevision,
  type DocumentRevisionId,
  type DocumentRevisionStatus,
  type NewDocumentRevision,
} from "./revisions";
export { renderDocumentTree, sectionText, type Section } from "./sections";
export { closedListProblem, groupTagsByKey, tagKey } from "./tags";
export { loadDocumentText, type DocumentText } from "./texts";
export { splitDocument, type Chunk, type SplitResult } from "./splitter";
export { tokenizerFor, type Tokenizer } from "./tokens";
export {
  countChunkPoints,
  countChunksByDocument,
  createChunkCollections,
  deleteChunkPoints,
  readChunkPoints,
  searchChunkPoints,
  updateChunkMetadata,
  writeChunkPoints,
  type ChunkFilter,
  type ChunkPayload,
  type ChunkPoint,
} from "./vectors";
export {
  checkTags,
  defaultBrowseLimit,
  findDocuments,
  findTags,
  listFolder,
  listTagKeys,
  maxBrowseLimit,
  type TagCheck,
  type TagCount,
  type TagKeyCount,
  type TagMatches,
} from "./browse";
export {
  maxSearchTopK,
  searchDocuments,
  type SearchFilter,
  type SearchHit,
} from "./search";
export {
  deleteDocument,
  maxDocumentTextBytes,
  maxTitleOrTagLength,
  upsertDocument,
  type DeleteResult,
  type DocumentInput,
  type UpsertResult,
} from "./writes";
