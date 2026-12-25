import { Test } from '@nestjs/testing';
import { I18nContext, I18nJsonLoader, I18nModule, I18nService } from 'nestjs-i18n';
import { join } from 'node:path';

/** The I18nService with the real translation files. */
export async function createRealI18n(): Promise<I18nService> {
  const module = await Test.createTestingModule({
    imports: [
      I18nModule.forRoot({
        fallbackLanguage: 'en',
        loader: I18nJsonLoader,
        loaderOptions: { path: join(__dirname, '../../src/common/i18n/translations'), watch: false },
        disableMiddleware: true,
        logging: false,
      }),
    ],
  }).compile();
  return module.get(I18nService);
}

/** Makes the code under test see a request in `language`. */
export function mockRequestLanguage(language: string): void {
  jest.spyOn(I18nContext, 'current').mockReturnValue({ lang: language } as I18nContext);
}
