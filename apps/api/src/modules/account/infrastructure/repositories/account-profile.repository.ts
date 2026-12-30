import { Injectable } from "@nestjs/common";

import type { AccountProfile as AccountProfileRow } from "@prisma/client";

import { PrismaService } from "@common/prisma/prisma.service";
import {
    PersonalDataCipher,
    SEALED_PREFIX,
} from "@modules/account/application/services/personal-data.cipher";

import type { AccountProfile } from "../../domain/account-profile";
import { AccountProfileRepository } from "../../domain/repositories/account-profile-repository.interface";

const SEALED = { startsWith: SEALED_PREFIX } as const;

/**
 * Профиль аккаунта в БД. Телефон, адрес и дата рождения пишутся шифртекстом и отдаются открытыми
 * (`PersonalDataCipher`), поэтому `birthday` — текстовая колонка с `YYYY-MM-DD` внутри шифра.
 */
@Injectable()
export class AccountProfilePrismaRepository implements AccountProfileRepository {
    constructor(
        private readonly prisma: PrismaService,
        private readonly cipher: PersonalDataCipher
    ) {}

    async find(userId: string): Promise<AccountProfile | null> {
        const row = await this.prisma.accountProfile.findUnique({ where: { userId } });
        return row ? this.toProfile(row) : null;
    }

    async save(userId: string, profile: AccountProfile): Promise<AccountProfile> {
        const data = {
            firstName: profile.firstName,
            lastName: profile.lastName,
            birthday: this.cipher.seal(profile.birthday),
            phone: this.cipher.seal(profile.phone),
            address: this.cipher.seal(profile.address),
        };
        const row = await this.prisma.accountProfile.upsert({
            where: { userId },
            create: { userId, ...data },
            update: data,
        });
        return this.toProfile(row);
    }

    async sealLegacy(): Promise<number> {
        const legacy = await this.prisma.accountProfile.findMany({
            where: {
                OR: [
                    { birthday: { not: null }, NOT: { birthday: SEALED } },
                    { phone: { not: null }, NOT: { phone: SEALED } },
                    { address: { not: null }, NOT: { address: SEALED } },
                ],
            },
            select: { userId: true, birthday: true, phone: true, address: true },
        });
        let sealed = 0;
        for (const { userId, ...stored } of legacy) {
            // Условие по прежним значениям: параллельный запуск на другой реплике или сохранение
            // профиля владельцем в этот момент не дадут зашифровать значение второй раз
            const result = await this.prisma.accountProfile.updateMany({
                where: { userId, ...stored },
                data: {
                    birthday: this.sealOnce(stored.birthday),
                    phone: this.sealOnce(stored.phone),
                    address: this.sealOnce(stored.address),
                },
            });
            sealed += result.count;
        }
        return sealed;
    }

    private sealOnce(stored: string | null): string | null {
        return this.cipher.isSealed(stored) ? stored : this.cipher.seal(stored);
    }

    private toProfile(row: AccountProfileRow): AccountProfile {
        return {
            firstName: row.firstName,
            lastName: row.lastName,
            birthday: this.cipher.open(row.birthday),
            phone: this.cipher.open(row.phone),
            address: this.cipher.open(row.address),
        };
    }
}
