import { Module } from '@nestjs/common';
import { DocumentsController } from './documents.controller';
import { DocumentsService } from './documents.service';
import { EmbeddingsModule } from '../embeddings/embeddings.module';

/**
 * Depends on EmbeddingsModule, not the other way round: saving a document
 * schedules embedding work, and nothing in the pipeline needs to know how
 * documents are written. Keeping the arrow pointing this way is what stops the
 * two becoming a circular import as M4 and M5 add readers.
 */
@Module({
  imports: [EmbeddingsModule],
  controllers: [DocumentsController],
  providers: [DocumentsService],
  exports: [DocumentsService],
})
export class DocumentsModule {}
