import { Injectable, NotFoundException } from "@nestjs/common";

import { FormPurpose, PortalFieldType, Prisma } from "@prisma/client";

import { ContentLocale, resolveLabel } from "@common/i18n";
import { PrismaService } from "@common/prisma/prisma.service";
import { MemberLifecycleStatusItemDto } from "@modules/portal/crm/entity-fields/api/dto/entity-fields-settings-response.dto";
import { ENTITY_DEFINITION_CODES } from "@modules/portal/crm/entity-fields/constants/entity-definition-codes";
import { CLUB_CONFIRMED_MEMBER_FIELD_KEYS } from "@modules/portal/crm/entity-fields/constants/member-field-keys";

/** Формы, которые заполняет сам участник, а не сотрудник клуба. */
const isMemberSide = (purpose: FormPurpose): boolean =>
    purpose === FormPurpose.public_registration || purpose === FormPurpose.member_cabinet;

/** Файлы, подпись и документ по значению не отсеять. */
const NOT_FILTERABLE: PortalFieldType[] = [
    PortalFieldType.file,
    PortalFieldType.signature,
    PortalFieldType.document,
];

export type FormFieldSchemaItem = {
    fieldKey: string;
    type: string;
    label: string | null;
    helpText: string | null;
    required: boolean;
    visible: boolean;
    readOnly: boolean;
    isMultiple: boolean;
    sectionCode: string | null;
    sortOrder: number;
    validationJson: Prisma.JsonValue | null;
    defaultValueJson: Prisma.JsonValue | null;
    options: { valueKey: string; label: string; color: string | null; sortOrder: number }[];
    /** Только у полей фильтра: показывать в фильтре списка сразу. */
    showInFilters?: boolean;
};

@Injectable()
export class FormSchemaService {
    constructor(private readonly prisma: PrismaService) {}

    private async getEntityDefinitionId(portalId: string, code: string): Promise<string> {
        const ed = await this.prisma.entityDefinition.findUnique({
            where: { portalId_code: { portalId, code } },
            select: { id: true },
        });
        if (!ed) {
            throw new NotFoundException(`Entity definition "${code}" not found for portal`);
        }
        return ed.id;
    }

    /** `locale` — язык подписей полей (см. {@link resolveLabel}). */
    async getFormSchema(
        portalId: string,
        entityCode: string,
        purpose: FormPurpose,
        locale: ContentLocale
    ): Promise<{ purpose: FormPurpose; fields: FormFieldSchemaItem[] }> {
        const entityDefinitionId = await this.getEntityDefinitionId(portalId, entityCode);
        const form = await this.prisma.formDefinition.findUnique({
            where: {
                portalId_entityDefinitionId_purpose: { portalId, entityDefinitionId, purpose },
            },
            include: {
                items: {
                    orderBy: { sortOrder: "asc" },
                    include: {
                        fieldDefinition: {
                            include: {
                                options: {
                                    where: { isActive: true },
                                    orderBy: { sortOrder: "asc" },
                                },
                            },
                        },
                    },
                },
            },
        });

        if (!form) {
            throw new NotFoundException(`Form not found for purpose ${purpose}`);
        }

        const memberSide = entityCode === ENTITY_DEFINITION_CODES.MEMBER && isMemberSide(purpose);
        const fields: FormFieldSchemaItem[] = [];
        for (const item of form.items) {
            const def = item.fieldDefinition;
            if (!def.isActive) {
                continue;
            }
            // флаги аудиторий ставит клуб: при вступлении их нет, в кабинете — только для чтения
            const clubConfirmed = memberSide && CLUB_CONFIRMED_MEMBER_FIELD_KEYS.has(def.fieldKey);
            if (clubConfirmed && purpose === FormPurpose.public_registration) {
                continue;
            }
            const readOnly = clubConfirmed || def.readOnlyOverride || item.readOnly;
            fields.push({
                fieldKey: def.fieldKey,
                type: def.type,
                label: resolveLabel(def, locale),
                helpText: def.helpText,
                required: item.required,
                visible: def.hidden ? false : item.visible,
                readOnly,
                isMultiple: def.isMultiple,
                sectionCode: item.sectionCode,
                sortOrder: item.sortOrder,
                validationJson: def.validationJson,
                defaultValueJson: def.defaultValueJson,
                options: def.options.map((o) => ({
                    valueKey: o.valueKey,
                    label: o.label,
                    color: o.color,
                    sortOrder: o.sortOrder,
                })),
            });
        }

        return { purpose, fields };
    }

    /**
     * Поля, по которым можно отсеять список любой сущности портала. `showInFilters` — поле стоит
     * в фильтре сразу, остальные сотрудник добавляет сам. Чувствительных полей здесь нет.
     */
    async getFilterableFields(
        portalId: string,
        entityCode: string,
        locale: ContentLocale
    ): Promise<FormFieldSchemaItem[]> {
        const entityDefinitionId = await this.getEntityDefinitionId(portalId, entityCode);
        const defs = await this.prisma.fieldDefinition.findMany({
            where: {
                entityDefinitionId,
                isActive: true,
                sensitive: false,
                type: { notIn: NOT_FILTERABLE },
            },
            orderBy: { sortOrder: "asc" },
            include: {
                options: { where: { isActive: true }, orderBy: { sortOrder: "asc" } },
            },
        });

        return defs.map((def) => ({
            fieldKey: def.fieldKey,
            type: def.type,
            label: resolveLabel(def, locale),
            helpText: def.helpText,
            required: false,
            visible: !def.hidden,
            readOnly: def.readOnlyOverride,
            isMultiple: def.isMultiple,
            sectionCode: null,
            sortOrder: def.sortOrder,
            validationJson: def.validationJson,
            defaultValueJson: def.defaultValueJson,
            options: def.options.map((o) => ({
                valueKey: o.valueKey,
                label: o.label,
                color: o.color,
                sortOrder: o.sortOrder,
            })),
            showInFilters: def.showInFilters,
        }));
    }

    async getMemberLifecycleStatusItems(
        portalId: string,
        locale: ContentLocale
    ): Promise<MemberLifecycleStatusItemDto[]> {
        const entityDefinitionId = await this.getEntityDefinitionId(
            portalId,
            ENTITY_DEFINITION_CODES.MEMBER
        );
        const set = await this.prisma.statusSet.findFirst({
            where: { portalId, code: "member_lifecycle", entityDefinitionId },
            include: {
                items: { where: { isActive: true }, orderBy: { sortOrder: "asc" } },
            },
        });
        if (!set) {
            return [];
        }
        return set.items.map((i) => ({
            id: i.id,
            key: i.key,
            label: resolveLabel(i, locale),
            color: i.color,
            sortOrder: i.sortOrder,
        }));
    }
}
