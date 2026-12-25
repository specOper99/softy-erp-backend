import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { BookingIntakeClientDto } from './booking-intake.dto';

describe('BookingIntakeClientDto', () => {
  const invalidFields = async (input: object) =>
    (await validate(plainToInstance(BookingIntakeClientDto, input))).map((error) => error.property);

  it('needs an email and a phone for a new client, because every client has both', async () => {
    await expect(invalidFields({ name: 'Zainab' })).resolves.toEqual(['email', 'phone']);
    await expect(invalidFields({ name: 'Zainab', email: 'z@example.test', phone: '0770' })).resolves.toEqual([]);
  });

  it('needs only the id of an existing client', async () => {
    await expect(invalidFields({ clientId: '19132f30-bd36-4369-8a8e-782b3c874fb6' })).resolves.toEqual([]);
  });
});
