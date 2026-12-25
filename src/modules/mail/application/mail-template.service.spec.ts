import type { ConfigService } from '@nestjs/config';
import type { TenantAwareRepository } from '../../../common/repositories/tenant-aware.repository';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import type { EmailTemplate } from '../infrastructure/persistence/email-template.entity';
import { MailTemplateService } from './mail-template.service';

describe('MailTemplateService', () => {
  const render = async (content: string, name: string) => {
    const service = new MailTemplateService(
      { get: (_key: string, fallback: string) => fallback } as unknown as ConfigService,
      { findOne: jest.fn().mockResolvedValue({ content }) } as unknown as TenantAwareRepository<EmailTemplate>,
    );
    const context = service.sanitizeContext({ name });
    const result = await TenantContextService.run('tenant-1', () => service.resolveTemplate('db', 'file', context));
    return result.html;
  };

  it("escapes a value in a studio's template exactly once", async () => {
    await expect(render('<p>{{name}}</p>', 'زينب & علي')).resolves.toBe('<p>زينب &amp; علي</p>');
  });

  it.each(['{{{name}}}', '{{&name}}', '{{~ &name}}'])('never puts raw HTML from a value into %s', async (content) => {
    await expect(render(content, '&lt;img src=x&gt;')).resolves.toBe('&lt;img src&#x3D;x&gt;');
  });
});
