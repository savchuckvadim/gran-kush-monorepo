import { Injectable, Logger } from "@nestjs/common";

import { EncryptionService } from "@encryption/application/services/encryption.service";

/** Префикс отличает зашифрованное значение от открытого, записанного до шифрования поля. */
export const SEALED_PREFIX = "enc1:";

/**
 * Персональные данные аккаунта (номер удостоверения, телефон, адрес, дата рождения) хранятся в БД
 * зашифрованными (AES-256-GCM): дамп базы или лишний SELECT не должны их раскрывать. Расшифровка
 * прозрачна для кода: репозиторий отдаёт значение открытым, пишет шифртекст.
 *
 * Старые значения без префикса читаются как есть и шифруются при старте API
 * (`PersonalDataBackfill`), поэтому переход не требует остановки.
 */
@Injectable()
export class PersonalDataCipher {
    private readonly logger = new Logger(PersonalDataCipher.name);

    constructor(private readonly encryption: EncryptionService) {}

    isSealed(stored: string | null): boolean {
        return stored !== null && stored.startsWith(SEALED_PREFIX);
    }

    /** Для записи в БД. Пустое значение остаётся пустым. */
    seal(plain: string | null | undefined): string | null {
        if (plain === null || plain === undefined || plain === "") {
            return null;
        }
        return `${SEALED_PREFIX}${this.encryption.encrypt(plain)}`;
    }

    /**
     * Для выдачи наружу. Не удалось расшифровать (сменили ключ) — значения нет, а не 500:
     * остальная запись от этого не страдает, а причину видно в логе.
     */
    open(stored: string | null): string | null {
        if (stored === null) {
            return null;
        }
        if (!this.isSealed(stored)) {
            return stored;
        }
        try {
            return this.encryption.decrypt(stored.slice(SEALED_PREFIX.length));
        } catch {
            this.logger.error(
                "Personal data cannot be decrypted: was ENCRYPTION_MASTER_KEY changed?"
            );
            return null;
        }
    }
}
