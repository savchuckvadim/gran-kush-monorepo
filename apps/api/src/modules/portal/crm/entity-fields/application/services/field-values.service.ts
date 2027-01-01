import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";

import { PortalFieldType, Prisma } from "@prisma/client";

import { ContentLocale, resolveLabel } from "@common/i18n";
import { PrismaService } from "@common/prisma/prisma.service";
import { DYNAMIC_FIELD_LIMITS } from "@modules/portal/crm/entity-fields/constants/dynamic-field-limits";
import { ENTITY_DEFINITION_CODES } from "@modules/portal/crm/entity-fields/constants/entity-definition-codes";
import { lockFieldValuesWrite } from "@modules/portal/crm/entity-fields/infrastructure/field-sensitivity-lock";

import { FieldValueSealer } from "./field-value-sealer";

type Tx = Prisma.TransactionClient;

@Injectable()
export class FieldValuesService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly sealer: FieldValueSealer
    ) {}

    toJson(value: unknown): Prisma.InputJsonValue {
        if (value === null || value === undefined) {
            return Prisma.JsonNull as unknown as Prisma.InputJsonValue;
        }
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
            return value;
        }
        if (Array.isArray(value)) {
            return value as Prisma.InputJsonValue;
        }
        return value as Prisma.InputJsonValue;
    }

    private async resolveMemberEntityRecordId(memberId: string, db: Tx): Promise<string> {
        const member = await db.member.findUnique({
            where: { id: memberId },
            select: { entityRecordId: true },
        });
        if (!member) {
            throw new NotFoundException(`Member ${memberId} not found`);
        }
        return member.entityRecordId;
    }

    async upsertMemberFieldValues(
        portalId: string,
        memberId: string,
        values: Record<string, unknown>,
        tx?: Tx
    ): Promise<void> {
        const entityRecordId = await this.resolveMemberEntityRecordId(memberId, tx ?? this.prisma);
        await this.upsertRecordFieldValues(
            portalId,
            ENTITY_DEFINITION_CODES.MEMBER,
            entityRecordId,
            values,
            tx
        );
    }

    /**
     * Универсальный upsert значений для любой EntityRecord по коду сущности. Значение
     * чувствительного поля пишется шифртекстом; флаг поля читается под блокировкой, которую
     * делит со сменой чувствительности (см. `field-sensitivity-lock`).
     */
    async upsertRecordFieldValues(
        portalId: string,
        entityCode: string,
        entityRecordId: string,
        values: Record<string, unknown>,
        tx?: Tx
    ): Promise<void> {
        if (!tx) {
            await this.prisma.$transaction((client) =>
                this.upsertRecordFieldValues(portalId, entityCode, entityRecordId, values, client)
            );
            return;
        }

        const entityDef = await tx.entityDefinition.findUniqueOrThrow({
            where: {
                portalId_code: { portalId, code: entityCode },
            },
        });
        await lockFieldValuesWrite(tx, entityDef.id);

        const defs = await tx.fieldDefinition.findMany({
            where: {
                entityDefinitionId: entityDef.id,
                fieldKey: { in: Object.keys(values) },
            },
        });
        const defByKey = new Map(defs.map((d) => [d.fieldKey, d]));

        const touchedDefIds: string[] = [];
        const rows: Prisma.FieldValueCreateManyInput[] = [];
        for (const [fieldKey, raw] of Object.entries(values)) {
            const def = defByKey.get(fieldKey);
            if (!def) {
                continue;
            }
            touchedDefIds.push(def.id);
            if (raw === undefined || raw === null) {
                continue;
            }
            const items = def.isMultiple && Array.isArray(raw) ? raw : [raw];
            // Каждый элемент — своя строка в БД; писатели проходят валидатор, это последний рубеж
            if (items.length > DYNAMIC_FIELD_LIMITS.multipleMaxItems) {
                throw new BadRequestException(`Field "${fieldKey}" has too many values`);
            }
            const place = { portalId, entityRecordId, fieldDefinitionId: def.id };
            for (const [valueIndex, item] of items.entries()) {
                rows.push({
                    ...place,
                    valueIndex,
                    valueJson: def.sensitive
                        ? await this.sealer.seal(place, item)
                        : this.toJson(item),
                });
            }
        }
        if (touchedDefIds.length === 0) {
            return;
        }

        await tx.fieldValue.deleteMany({
            where: { entityRecordId, fieldDefinitionId: { in: touchedDefIds } },
        });
        if (rows.length > 0) {
            await tx.fieldValue.createMany({ data: rows });
        }
    }

    async getMemberFieldRows(memberId: string) {
        const entityRecordId = await this.resolveMemberEntityRecordId(memberId, this.prisma);
        return this.getRecordFieldRows(entityRecordId);
    }

    /** Значения записи вместе со схемой полей; чувствительные — уже открытые. */
    async getRecordFieldRows(entityRecordId: string) {
        const rows = await this.prisma.fieldValue.findMany({
            where: { entityRecordId },
            include: { fieldDefinition: true },
            orderBy: [{ fieldDefinitionId: "asc" }, { valueIndex: "asc" }],
        });
        return this.sealer.openRows(rows);
    }

    async getMemberFieldsPayload(
        memberId: string,
        locale: ContentLocale
    ): Promise<
        {
            fieldKey: string;
            type: PortalFieldType;
            label: string | null;
            value: unknown;
        }[]
    > {
        const entityRecordId = await this.resolveMemberEntityRecordId(memberId, this.prisma);
        return this.getRecordFieldsPayload(entityRecordId, locale);
    }

    /** Универсальное чтение значений записи (сгруппировано по полям, multi → массив). */
    async getRecordFieldsPayload(
        entityRecordId: string,
        locale: ContentLocale
    ): Promise<
        {
            fieldKey: string;
            type: PortalFieldType;
            label: string | null;
            value: unknown;
        }[]
    > {
        const rows = await this.getRecordFieldRows(entityRecordId);
        const byDef = new Map<
            string,
            { def: (typeof rows)[0]["fieldDefinition"]; values: unknown[] }
        >();

        for (const row of rows) {
            const id = row.fieldDefinitionId;
            let bucket = byDef.get(id);
            if (!bucket) {
                bucket = { def: row.fieldDefinition, values: [] };
                byDef.set(id, bucket);
            }
            bucket.values.push(row.valueJson);
        }

        const out: {
            fieldKey: string;
            type: PortalFieldType;
            label: string | null;
            value: unknown;
            sortOrder: number;
        }[] = [];
        for (const { def, values } of byDef.values()) {
            const value = def.isMultiple ? values : (values[0] ?? null);
            out.push({
                fieldKey: def.fieldKey,
                type: def.type,
                label: resolveLabel(def, locale),
                value,
                sortOrder: def.sortOrder,
            });
        }
        out.sort((a, b) => a.sortOrder - b.sortOrder);
        return out.map(({ sortOrder: _s, ...rest }) => rest);
    }
}
