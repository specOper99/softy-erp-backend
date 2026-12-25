import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdateStudioSettingsDto } from './studio-settings.dto';

describe('UpdateStudioSettingsDto', () => {
  const errorsFor = (timezone: string) => validate(plainToInstance(UpdateStudioSettingsDto, { timezone }));

  it('accepts only a real timezone, because an unknown one would silently count as UTC', async () => {
    await expect(errorsFor('Asia/Baghdad')).resolves.toEqual([]);
    await expect(errorsFor('Asia/Bagdad')).resolves.toHaveLength(1);
  });
});
