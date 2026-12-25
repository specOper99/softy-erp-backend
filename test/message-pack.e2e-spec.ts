import type { INestApplication } from '@nestjs/common';
import { unpack } from 'msgpackr';
import request from 'supertest';
import { createE2eApp } from './utils/create-e2e-app';

describe('MessagePack Negotiation (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createE2eApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it('/api/v1/health/live (GET) - should return JSON by default', async () => {
    const response = await request(app.getHttpServer()).get('/api/v1/health/live').expect(200);

    expect(response.headers['content-type']).toMatch(/application\/json/);
    expect(response.body.data).toEqual({ status: 'ok' });
  });

  it('/api/v1/health/live (GET) - should return MessagePack when requested', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/v1/health/live')
      .set('Accept', 'application/x-msgpack')
      .buffer(true)
      .parse((res, callback) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => callback(null, Buffer.concat(chunks)));
      })
      .expect(200);

    expect(response.headers['content-type']).toMatch(/application\/x-msgpack/);

    const decodedBody = unpack(response.body);
    expect(decodedBody.data).toEqual({ status: 'ok' });
  });

  it('/api/v1/health/live (GET) - should return JSON when explicitly requested', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/v1/health/live')
      .set('Accept', 'application/json')
      .expect(200);

    expect(response.headers['content-type']).toMatch(/application\/json/);
    expect(response.body.data).toEqual({ status: 'ok' });
  });
});
