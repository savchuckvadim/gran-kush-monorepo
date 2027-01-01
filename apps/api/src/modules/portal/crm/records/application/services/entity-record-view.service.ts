import { Injectable, NotFoundException } from "@nestjs/common";

import { ContentLocale } from "@common/i18n";
import { PrismaService } from "@common/prisma/prisma.service";
import { FieldValueSealer } from "@modules/portal/crm/entity-fields/application/services/field-value-sealer";
import {
    type EntityRecordView,
    toEntityRecordView,
} from "@modules/portal/crm/records/application/mappers/entity-record-view.mapper";
import {
    ENTITY_RECORD_INCLUDE,
    type EntityRecordWithRelations,
} from "@modules/portal/crm/records/infrastructure/prisma-includes/entity-record.include";

/**
 * Запись смарт-процесса для API. Значения чувствительных полей лежат в БД шифртекстом, поэтому
 * строку превращают в представление только здесь: сначала значения открываются, потом маппер.
 */
@Injectable()
export class EntityRecordViewService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly sealer: FieldValueSealer
    ) {}

    async toView(
        code: string,
        row: EntityRecordWithRelations,
        locale: ContentLocale
    ): Promise<EntityRecordView> {
        const fieldValues = await this.sealer.openRows(row.fieldValues);
        return toEntityRecordView(code, { ...row, fieldValues }, locale);
    }

    /** Полное представление записи, когда definition уже разрезолвлен. */
    async getOrThrow(
        portalId: string,
        code: string,
        entityDefinitionId: string,
        recordId: string,
        locale: ContentLocale
    ): Promise<EntityRecordView> {
        const row = await this.prisma.entityRecord.findFirst({
            where: { id: recordId, portalId, entityDefinitionId },
            include: ENTITY_RECORD_INCLUDE,
        });
        if (!row) {
            throw new NotFoundException("Record not found");
        }
        return this.toView(code, row, locale);
    }
}
