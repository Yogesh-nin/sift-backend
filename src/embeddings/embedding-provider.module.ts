import { Global, Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import {
  EmbeddingProvider,
  FakeEmbeddingProvider,
  GeminiEmbeddingProvider,
} from './embedding-provider';

/**
 * Selects the embedding implementation from configuration, once, here.
 *
 * Global for the same reason `MailerModule` is: M4's search and M5's chat both need
 * to embed a query, and neither should have to re-import this to do it.
 *
 * The selection is explicit config rather than "use Gemini if an API key happens to
 * be present". A missing key falling back to fake vectors would produce a system
 * that boots cleanly, indexes everything, answers every search — and returns
 * nonsense, with no error anywhere to explain it. Joi already refuses to boot
 * without a key when `gemini` is selected, so the two halves agree.
 */
@Global()
@Module({
  imports: [ConfigModule],
  providers: [
    {
      provide: EmbeddingProvider,
      inject: [ConfigService],
      useFactory: (config: ConfigService): EmbeddingProvider =>
        config.get<string>('EMBEDDING_PROVIDER') === 'fake'
          ? new FakeEmbeddingProvider()
          : new GeminiEmbeddingProvider(config),
    },
  ],
  exports: [EmbeddingProvider],
})
export class EmbeddingProviderModule {}
