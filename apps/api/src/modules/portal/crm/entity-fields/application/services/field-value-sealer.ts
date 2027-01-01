import { Injectable } from "@nestjs/common";

import {
    isPortalCiphertext,
    PORTAL_CIPHER_PURPOSES,
    PortalCipherService,
} from "@encryption/application/services/portal-cipher.service";
import { Prisma } from "@prisma/client";

import { FIELD_SENSITIVITY_CONVERSION } from "@modules/portal/crm/entity-fields/constants/dynamic-field-limits";

type Tx = Prisma.TransactionClient;

/** Место значения: к нему привязан шифртекст, в другой записи или поле он не расшифруется. */
export interface FieldValueRef {
    portalId: string;
    entityRecordId: string;
    fieldDefinitionId: string;
}

/** Строка `field_values` вместе с флагом своего поля. */
export interface StoredFieldValue extends FieldValueRef {
    valueJson: Prisma.JsonValue;
    fieldDefinition: { sensitive: boolean };
}

const context = (ref: FieldValueRef): string =>
    `field_value:${ref.entityRecordId}:${ref.fieldDefinitionId}`;

/**
 * Значения чувствительных полей (TASK-825). В `field_values.value_json` у такого поля лежит
 * JSON-строка `pc1.…` — шифртекст ключа портала (цель `records`), привязанный к записи и полю.
 *
 * Все, кто пишет и читает значения целиком, идут через этот класс: запись запечатывает значение,
 * чтение открывает строки поля с флагом `sensitive`. Поиск и фильтры такие поля пропускают.
 */
@Injectable()
export class FieldValueSealer {
    constructor(private readonly cipher: PortalCipherService) {}

    seal(ref: FieldValueRef, value: unknown): Promise<string> {
        return this.cipher.encryptJson(
            ref.portalId,
            PORTAL_CIPHER_PURPOSES.records,
            context(ref),
            value
        );
    }

    async open(ref: FieldValueRef, stored: Prisma.JsonValue): Promise<Prisma.JsonValue> {
        if (!isPortalCiphertext(stored)) {
            return stored;
        }
        return this.cipher.decryptJson<Prisma.JsonValue>(
            ref.portalId,
            PORTAL_CIPHER_PURPOSES.records,
            context(ref),
            stored
        );
    }

    /** Те же строки с открытыми значениями чувствительных полей. */
    openRows<T extends StoredFieldValue>(rows: T[]): Promise<T[]> {
        return Promise.all(
            rows.map(async (row) =>
                row.fieldDefinition.sensitive
                    ? { ...row, valueJson: await this.open(row, row.valueJson) }
                    : row
            )
        );
    }

    /**
     * Переводит все значения поля в новый вид: шифртекст при `sensitive`, открытые значения без
     * него. Вызывается в транзакции смены флага под `lockFieldSensitivityChange`.
     */
    async convertField(tx: Tx, fieldDefinitionId: string, sensitive: boolean): Promise<void> {
        let after: string | undefined;
        for (;;) {
            const rows = await tx.fieldValue.findMany({
                where: { fieldDefinitionId },
                orderBy: { id: "asc" },
                take: FIELD_SENSITIVITY_CONVERSION.batchSize,
                ...(after && { cursor: { id: after }, skip: 1 }),
                select: {
                    id: true,
                    portalId: true,
                    entityRecordId: true,
                    fieldDefinitionId: true,
                    valueJson: true,
                },
            });
            for (const row of rows) {
                const value = sensitive
                    ? await this.seal(row, row.valueJson)
                    : await this.open(row, row.valueJson);
                await tx.fieldValue.update({
                    where: { id: row.id },
                    data: { valueJson: value ?? Prisma.JsonNull },
                });
            }
            if (rows.length < FIELD_SENSITIVITY_CONVERSION.batchSize) {
                return;
            }
            after = rows[rows.length - 1].id;
        }
    }
}
