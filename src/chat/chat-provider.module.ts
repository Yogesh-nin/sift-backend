import { Global, Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import {
  ChatProvider,
  FakeChatProvider,
  GeminiChatProvider,
} from './chat-provider';

/**
 * Selects the chat implementation from configuration, once, here.
 *
 * The selection is explicit config rather than "use Gemini if an API key happens
 * to be present", for the reason D-62 recorded for embeddings and which applies
 * at least as strongly to generation: a silent fallback produces a system that
 * boots cleanly, answers every question, and is entirely fabricating. Joi refuses
 * to boot without a key when `gemini` is selected, so the two halves agree.
 *
 * Global, matching `EmbeddingProviderModule` and `MailerModule`, so the e2e
 * harness overrides one token and every consumer picks it up.
 */
@Global()
@Module({
  imports: [ConfigModule],
  providers: [
    {
      provide: ChatProvider,
      inject: [ConfigService],
      useFactory: (config: ConfigService): ChatProvider =>
        config.get<string>('CHAT_PROVIDER') === 'fake'
          ? new FakeChatProvider()
          : new GeminiChatProvider(config),
    },
  ],
  exports: [ChatProvider],
})
export class ChatProviderModule {}
