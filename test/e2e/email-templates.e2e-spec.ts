import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { createE2eApp } from '../utils/create-e2e-app';
import { seedTestDatabase } from '../utils/seed-data';
import { TEST_SECRETS } from '../secrets';

describe('Email Templates (E2E)', () => {
  let app: INestApplication;
  let adminToken: string;
  let _tenantId: string;

  beforeAll(async () => {
    app = await createE2eApp();

    // Seed test database to get admin user
    const dataSource = app.get(DataSource);
    const seedData = await seedTestDatabase(dataSource);
    const email = seedData.admin.email;
    const password = process.env.SEED_ADMIN_PASSWORD || TEST_SECRETS.SEED_FALLBACK;
    const tenantHost = `${seedData.tenantId}.example.com`;

    const loginResponse = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Host', tenantHost)
      .send({ email, password });

    adminToken = loginResponse.body.data.accessToken;
    _tenantId = seedData.tenantId;
  });

  afterAll(async () => {
    await app.close();
  });

  const templateDto = {
    name: 'test-template',
    subject: 'Test Subject {{name}}',
    content: '<h1>Hello {{name}}</h1>',
    variables: ['name'],
  };

  let templateId: string;

  it('/email-templates (POST) - Create Template', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/v1/email-templates')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(templateDto)
      .expect(201);

    expect(response.body.data.id).toBeDefined();
    expect(response.body.data.name).toBe(templateDto.name);
    templateId = response.body.data.id;
  });

  it('/email-templates (GET) - List Templates', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/v1/email-templates')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    expect(Array.isArray(response.body.data)).toBe(true);
    const found = response.body.data.find((t: any) => t.id === templateId);
    expect(found).toBeDefined();
  });

  it('/email-templates/:id (GET) - Get Template', async () => {
    const response = await request(app.getHttpServer())
      .get(`/api/v1/email-templates/${templateId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    expect(response.body.data.id).toBe(templateId);
  });

  it('/email-templates/preview (POST) - Preview Template', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/v1/email-templates/preview')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        content: templateDto.content,
        data: { name: 'World' },
      })
      .expect(201);

    expect(response.body.data.html).toContain('Hello World');
  });

  it('/email-templates/:id (PUT) - Update Template', async () => {
    const response = await request(app.getHttpServer())
      .put(`/api/v1/email-templates/${templateId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ subject: 'Updated Subject' })
      .expect(200);

    expect(response.body.data.subject).toBe('Updated Subject');
  });

  it('/email-templates/:id (DELETE) - Delete Template', async () => {
    await request(app.getHttpServer())
      .delete(`/api/v1/email-templates/${templateId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    await request(app.getHttpServer())
      .get(`/api/v1/email-templates/${templateId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(404);
  });
});
