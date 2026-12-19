-- The most tokens a chunk of this data source may hold. Changing it changes
-- nothing until `bun run rechunk --data-source <name>` re-splits every
-- document (unchanged chunk texts keep their vectors). At most 2048: the
-- embedder sends 128 chunks per request, and 128 x 2048 tokens stays under
-- the embedding API's per-request limit.
ALTER TABLE data_sources
  ADD COLUMN max_chunk_size integer NOT NULL DEFAULT 512
    CHECK (max_chunk_size BETWEEN 64 AND 2048);
