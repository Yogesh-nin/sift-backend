-- HNSW index for cosine similarity search over chunk embeddings.
-- Gemini embeddings are typically compared with cosine distance, hence vector_cosine_ops.
CREATE INDEX "chunks_embedding_hnsw_idx" ON "chunks" USING hnsw ("embedding" vector_cosine_ops);
