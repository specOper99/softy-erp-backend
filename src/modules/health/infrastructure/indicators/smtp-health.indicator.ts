import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HealthIndicatorResult, HealthIndicatorService } from '@nestjs/terminus';
import * as net from 'node:net';
import { toErrorMessage } from '../../../../common/utils/error.util';

@Injectable()
export class SmtpHealthIndicator {
  private readonly host: string;
  private readonly port: number;

  constructor(
    private readonly configService: ConfigService,
    private readonly healthIndicatorService: HealthIndicatorService,
  ) {
    this.host = this.configService.get<string>('SMTP_HOST') || 'localhost';
    this.port = this.configService.get<number>('SMTP_PORT') || 587;
  }

  async isHealthy(key: string): Promise<HealthIndicatorResult> {
    const check = this.healthIndicatorService.check(key);
    const socket = new net.Socket();
    const timeout = 5000;

    return new Promise((resolve) => {
      const cleanup = () => {
        socket.removeAllListeners();
        socket.destroy();
      };

      socket.setTimeout(timeout);

      socket.once('connect', () => {
        cleanup();
        resolve(check.up({ host: this.host, port: this.port }));
      });

      socket.once('timeout', () => {
        cleanup();
        resolve(check.down({ message: 'Connection timeout' }));
      });

      socket.once('error', (error) => {
        cleanup();
        resolve(check.down({ message: error.message }));
      });

      try {
        socket.connect(this.port, this.host);
      } catch (error) {
        cleanup();
        resolve(check.down({ message: toErrorMessage(error) }));
      }
    });
  }
}
