-- Remember the document scope of a question so Retry searches the same documents.
ALTER TABLE "messages" ADD COLUMN "document_ids" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[];
