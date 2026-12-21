-- A data source is a top-level folder of the source bucket. Its documents are
-- the files below it.
CREATE TABLE data_sources (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- The bucket's top-level folder name, so it cannot contain "/".
  name            text NOT NULL UNIQUE CHECK (name ~ '^[^/]+$'),
  -- Random and never reused: the key for this data source in Qdrant, so
  -- renaming the data source never touches its points.
  uid             text NOT NULL UNIQUE,
  embedding_model text NOT NULL,
  -- Whether ingest asks Tika to OCR PDF pages that have no text layer. Off by
  -- default: OCR is slow and only helps scanned documents. Changing it does
  -- not re-read files already ingested; `bun run rechunk` does.
  ocr_enabled     boolean NOT NULL DEFAULT false,
  -- The most tokens a chunk of this data source may hold. Changing it changes
  -- nothing until `bun run rechunk --data-source <name>` re-splits every
  -- document (unchanged chunk texts keep their vectors). At most 2048: the
  -- embedder sends 128 chunks per request, and 128 x 2048 tokens stays under
  -- the embedding API's per-request limit.
  max_chunk_size  integer NOT NULL DEFAULT 512
    CHECK (max_chunk_size BETWEEN 64 AND 2048),
  created_at      timestamptz NOT NULL DEFAULT now()
);

-- One row per revision of a document, so its history stays as it was: a row
-- is never updated except to change its status from latest to superseded (a
-- newer revision replaced it) or to deleted (the file left the source).
CREATE TABLE documents (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  data_source_id    bigint NOT NULL REFERENCES data_sources (id),
  -- The file's path inside the data source.
  document_id       text NOT NULL,
  title             text NOT NULL,
  mime_type         text NOT NULL,
  -- [document_id, nearest folder, ..., data source name].
  parents           text[] NOT NULL CHECK (parents[1] = document_id),
  tags              text[] NOT NULL DEFAULT '{}',
  -- When the source last changed the document (S3 LastModified for now).
  source_updated_at timestamptz NOT NULL,
  -- A content_hash change means re-chunking and re-embedding; a metadata_hash
  -- change alone (title, tags, parents, source_updated_at) does not.
  content_hash      text NOT NULL,
  metadata_hash     text NOT NULL,
  -- Lets ingest skip downloading files that have not changed since this
  -- revision was recorded.
  s3_etag           text NOT NULL,
  -- Size in bytes of the extracted text.
  text_size         integer NOT NULL CHECK (text_size >= 0),
  -- Number of chunks, and so of Qdrant points, written for this revision.
  chunk_count       integer NOT NULL CHECK (chunk_count >= 0),
  status            text NOT NULL CHECK (status IN ('latest', 'superseded', 'deleted')),
  created_at        timestamptz NOT NULL DEFAULT now()
);

-- At most one current revision per document. Being unique, this index makes a
-- concurrent second writer fail instead of leaving two latest rows.
CREATE UNIQUE INDEX documents_one_latest
  ON documents (data_source_id, document_id)
  WHERE status = 'latest';

CREATE INDEX documents_history
  ON documents (data_source_id, document_id, created_at DESC);

-- Browsing reads the latest revisions only, so every index is partial on
-- status = 'latest': superseded and deleted revisions stay out of them, and
-- a query must repeat that condition for Postgres to use them.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Everything under a folder, at any depth: parents @> ARRAY['runbooks/'].
CREATE INDEX documents_latest_parents
  ON documents USING GIN (parents) WHERE status = 'latest';

-- A folder's direct documents, one page at a time: parents[2] is the nearest
-- folder, or the data source name for a document at the root; document_id
-- makes each page a range scan in listing order.
CREATE INDEX documents_latest_parent
  ON documents (data_source_id, (parents[2]), document_id)
  WHERE status = 'latest';

-- Title search by substring (ILIKE '%q%') and by trigram similarity (q <%
-- title), which tolerates typos.
CREATE INDEX documents_latest_title
  ON documents USING GIN (title gin_trgm_ops) WHERE status = 'latest';

-- Tag filters: tags && ARRAY['runbook', 'incident'].
CREATE INDEX documents_latest_tags
  ON documents USING GIN (tags) WHERE status = 'latest';
