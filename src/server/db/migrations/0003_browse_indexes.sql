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
