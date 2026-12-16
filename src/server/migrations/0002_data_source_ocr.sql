-- Whether ingest asks Tika to OCR PDF pages that have no text layer. Off by
-- default: OCR is slow and only helps scanned documents. Changing it does
-- not re-read files already ingested; `bun run rechunk` does.
ALTER TABLE data_sources
  ADD COLUMN ocr_enabled boolean NOT NULL DEFAULT false;
