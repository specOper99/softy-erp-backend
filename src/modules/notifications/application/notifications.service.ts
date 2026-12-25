import { Injectable } from '@nestjs/common';
import { NotificationFrequency, NotificationType } from '../domain/enums/notification.enum';
import { NotificationPreferencesService } from './notification-preferences.service';

@Injectable()
export class NotificationsService {
  constructor(private readonly preferencesService: NotificationPreferencesService) {}

  async shouldSendEmail(userId: string, type: NotificationType): Promise<boolean> {
    const pref = await this.preferencesService.getPreference(userId, type);
    // Default to true if no preference set
    return pref ? pref.emailEnabled && pref.frequency !== NotificationFrequency.NONE : true;
  }

  async shouldSendInApp(userId: string, type: NotificationType): Promise<boolean> {
    const pref = await this.preferencesService.getPreference(userId, type);
    // Default to true if no preference set
    return pref ? pref.inAppEnabled : true;
  }
}
