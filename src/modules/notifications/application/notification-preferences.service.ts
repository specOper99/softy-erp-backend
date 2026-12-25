import { Injectable } from '@nestjs/common';
import { UpdateNotificationPreferenceDto } from '../api/dto/notification-preference.dto';
import { NotificationPreference } from '../domain/entities/notification-preference.entity';
import { NotificationFrequency, NotificationType } from '../domain/enums/notification.enum';
import { NotificationPreferenceRepository } from '../infrastructure/notification-preference.repository';

@Injectable()
export class NotificationPreferencesService {
  constructor(private readonly preferenceRepo: NotificationPreferenceRepository) {}

  async getUserPreferences(userId: string): Promise<NotificationPreference[]> {
    const preferences = await this.preferenceRepo.find({ where: { userId }, take: 100 });
    return preferences.map((preference) => this.withoutDigest(preference));
  }

  async updatePreferences(userId: string, updates: UpdateNotificationPreferenceDto[]) {
    // Process bulk updates
    const results = [];
    for (const update of updates) {
      let pref = await this.preferenceRepo.findOne({
        where: { userId, notificationType: update.notificationType },
      });

      if (!pref) {
        pref = this.preferenceRepo.create({
          userId,
          notificationType: update.notificationType,
        });
      }

      if (update.emailEnabled !== undefined) pref.emailEnabled = update.emailEnabled;
      if (update.inAppEnabled !== undefined) pref.inAppEnabled = update.inAppEnabled;
      if (update.frequency !== undefined) pref.frequency = update.frequency;

      results.push(await this.preferenceRepo.save(this.withoutDigest(pref)));
    }
    return results;
  }

  /** Nothing sends digests, so a stored DAILY_DIGEST has always meant: at once. */
  private withoutDigest(preference: NotificationPreference): NotificationPreference {
    if (preference.frequency === NotificationFrequency.DAILY_DIGEST) {
      preference.frequency = NotificationFrequency.IMMEDIATE;
    }
    return preference;
  }

  async getPreference(userId: string, type: NotificationType): Promise<NotificationPreference | null> {
    return this.preferenceRepo.findOne({
      where: { userId, notificationType: type },
    });
  }
}
