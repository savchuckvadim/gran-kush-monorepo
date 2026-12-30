import { Injectable, Logger, OnApplicationBootstrap } from "@nestjs/common";

import { AccountProfileRepository } from "@modules/account/domain/repositories/account-profile-repository.interface";
import { UserDocumentRepository } from "@modules/account/domain/repositories/user-document-repository.interface";

/**
 * Персональные данные, записанные открытым текстом до шифрования поля (номера документов — до
 * TASK-704, телефон, адрес и дата рождения профиля — до TASK-824), шифруются при старте API.
 * Повторный запуск (другая реплика, перезапуск) ничего не меняет: уже зашифрованное пропускается.
 * Сбой не мешает запуску: значения останутся читаемыми, а попытка повторится на следующем старте.
 */
@Injectable()
export class PersonalDataBackfill implements OnApplicationBootstrap {
    private readonly logger = new Logger(PersonalDataBackfill.name);

    constructor(
        private readonly documents: UserDocumentRepository,
        private readonly profiles: AccountProfileRepository
    ) {}

    async onApplicationBootstrap(): Promise<void> {
        await this.run("document number(s)", () => this.documents.sealLegacyNumbers());
        await this.run("account profile(s)", () => this.profiles.sealLegacy());
    }

    /** Наборы независимы: сбой одного не отменяет шифрование другого. */
    private async run(subject: string, seal: () => Promise<number>): Promise<void> {
        try {
            const sealed = await seal();
            if (sealed > 0) {
                this.logger.log(`Encrypted ${sealed} legacy ${subject}`);
            }
        } catch (error: unknown) {
            this.logger.error(`Backfill of legacy ${subject} failed: ${String(error)}`);
        }
    }
}
