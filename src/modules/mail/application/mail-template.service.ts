import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as Handlebars from 'handlebars';
import { TenantAwareRepository } from '../../../common/repositories/tenant-aware.repository';
import { TenantContextService } from '../../../common/services/tenant-context.service';
import { toErrorMessage } from '../../../common/utils/error.util';
import { toPlainText } from '../../../common/utils/plain-text.util';
import { EmailTemplate } from '../infrastructure/persistence/email-template.entity';

const EMAIL_TEMPLATE_REPO_TOKEN = 'EMAIL_TEMPLATE_TENANT_REPO';

export interface TemplateResolutionResult {
  template?: string;
  html?: string;
}

/**
 * Service for email template resolution, compilation, and content sanitization.
 * Handles Handlebars templates from database (tenant-specific) or filesystem fallback.
 */
@Injectable()
export class MailTemplateService {
  private readonly logger = new Logger(MailTemplateService.name);
  private readonly companyName: string;
  private readonly companyUrl: string;

  constructor(
    private readonly configService: ConfigService,
    @Optional()
    @Inject(EMAIL_TEMPLATE_REPO_TOKEN)
    private readonly templateRepository?: TenantAwareRepository<EmailTemplate>,
  ) {
    this.companyName = this.configService.get('COMPANY_NAME', 'Soft-y');
    this.companyUrl = this.configService.get('COMPANY_URL', 'https://erp.soft-y.org');
  }

  /**
   * Get company name for email context
   */
  getCompanyName(): string {
    return this.companyName;
  }

  /**
   * Get company URL for email context
   */
  getCompanyUrl(): string {
    return this.companyUrl;
  }

  /**
   * Resolve template from DB or fall back to filesystem
   */
  async resolveTemplate(
    dbName: string,
    fileTemplate: string,
    context: Record<string, unknown>,
  ): Promise<TemplateResolutionResult> {
    if (!this.templateRepository) {
      return { template: fileTemplate };
    }

    try {
      const tenantId = TenantContextService.getTenantId();
      if (tenantId) {
        const dbTemplate = await this.templateRepository.findOne({
          where: { name: dbName, tenantId },
        });

        if (dbTemplate) {
          const compiled = Handlebars.compile(this.escapeEveryValue(dbTemplate.content));
          const html = compiled(context);
          return { html };
        }
      }
    } catch (e) {
      this.logger.warn(`Failed to resolve DB template ${dbName}, falling back to file: ${toErrorMessage(e)}`);
    }

    return { template: fileTemplate };
  }

  /** Values are plain text, so `{{{name}}}` and `{{&name}}` in a studio's template are escaped like `{{name}}`. */
  private escapeEveryValue(template: string): string {
    return template.replace(/\{\{\{([^{}]*)\}\}\}/g, '{{$1}}').replace(/\{\{(~?)\s*&/g, '{{$1');
  }

  /**
   * Inject locale-specific context variables and sanitize content
   */
  sanitizeContext(context: Record<string, unknown>, locale = 'en'): Record<string, unknown> {
    const isRtl = ['ar', 'ku'].includes(locale);
    const sanitized = this.recursiveSanitize(context);

    return {
      ...sanitized,
      direction: isRtl ? 'rtl' : 'ltr',
      textAlign: isRtl ? 'right' : 'left',
      locale,
    };
  }

  /**
   * Recursively turn all string values in an object into plain text; the templates escape it
   */
  recursiveSanitize<T>(context: T): T {
    if (typeof context !== 'object' || context === null) {
      if (typeof context === 'string') {
        return toPlainText(context) as unknown as T;
      }
      return context;
    }

    if (Array.isArray(context)) {
      const arr = context as unknown[];
      return arr.map((item) => this.recursiveSanitize(item)) as unknown as T;
    }

    const sanitized = {} as Record<string, unknown>;
    const obj = context as Record<string, unknown>;
    for (const key in obj) {
      if (Object.hasOwn(obj, key)) {
        sanitized[key] = this.recursiveSanitize(obj[key]);
      }
    }
    return sanitized as T;
  }

  /**
   * Format a date in a human-readable format
   */
  formatDate(date: Date): string {
    return new Date(date).toLocaleDateString('en-US', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });
  }

  /**
   * Format a number as currency
   */
  formatCurrency(amount: number, currency = 'USD'): string {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency,
    }).format(amount);
  }

  /**
   * Build common email context with company info and current year
   */
  buildCommonContext(additionalContext?: Record<string, unknown>): Record<string, unknown> {
    return {
      ...additionalContext,
      year: new Date().getFullYear(),
      companyName: this.companyName,
      companyUrl: this.companyUrl,
    };
  }
}
