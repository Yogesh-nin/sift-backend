import { Module } from '@nestjs/common';
import { ChatController } from './chat.controller';
import { ChatService } from './chat.service';
import { SearchModule } from '../search/search.module';

/**
 * `SearchModule` is the one real import: RAG retrieval calls `SearchService`
 * in-process rather than issuing an HTTP request to itself, which is what
 * `search.module.ts` has exported it for since M4. Going over HTTP would mean a
 * second round of authentication, a second membership check, and a network hop to
 * localhost — all to reach a function in the same process, and all of it new
 * surface on which the `orgId` could be lost in translation.
 *
 * `PrismaModule` and `ChatProviderModule` are `@Global()`, so nothing else needs
 * importing here.
 *
 * The dependency arrow runs chat → search → (embeddings provider) and never back,
 * matching the direction documents → embeddings already established.
 */
@Module({
  imports: [SearchModule],
  controllers: [ChatController],
  providers: [ChatService],
})
export class ChatModule {}
