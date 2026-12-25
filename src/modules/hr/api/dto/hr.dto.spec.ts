import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateStaffDto, UpdateProfileDto } from './hr.dto';

describe('HR profile DTOs', () => {
  const salaryErrors = async (baseSalary: unknown) =>
    (await validate(plainToInstance(UpdateProfileDto, { baseSalary }))).map((error) => error.property);

  it.each([0, 750, 750.25, 9_999_999_999.99])('accepts a salary of %s', async (salary) => {
    expect(await salaryErrors(salary)).toEqual([]);
  });

  it.each([-1, 0.001, 10_000_000_000, '750', Number.NaN])('refuses a salary of %s', async (salary) => {
    expect(await salaryErrors(salary)).toEqual(['baseSalary']);
  });

  it('needs a salary for a new staff member', async () => {
    const errors = await validate(
      plainToInstance(CreateStaffDto, { user: { email: 'sara@studio.test', password: 'Str0ng!Pass' }, profile: {} }),
    );
    expect(errors.map((error) => [error.property, error.children?.map((child) => child.property)])).toEqual([
      ['profile', ['baseSalary']],
    ]);
  });
});
