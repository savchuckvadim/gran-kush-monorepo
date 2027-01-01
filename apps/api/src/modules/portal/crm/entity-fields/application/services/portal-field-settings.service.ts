import {
    BadRequestException,
    ConflictException,
    Injectable,
    NotFoundException,
} from "@nestjs/common";

import { FieldOption, Prisma } from "@prisma/client";

import { PrismaService } from "@common/prisma/prisma.service";
import type {
    CreatePortalMemberFieldDto,
    UpdatePortalMemberFieldDto,
} from "@modules/portal/crm/entity-fields/api/dto/portal-field-settings.dto";
import { FIELD_SENSITIVITY_CONVERSION } from "@modules/portal/crm/entity-fields/constants/dynamic-field-limits";
import {
    type FieldSensitivityInput,
    fieldSensitivityViolation,
} from "@modules/portal/crm/entity-fields/domain/field-sensitivity";
import { lockFieldSensitivityChange } from "@modules/portal/crm/entity-fields/infrastructure/field-sensitivity-lock";

import { FieldValueSealer } from "./field-value-sealer";

export type MemberFieldDefinitionWithOptions = Prisma.FieldDefinitionGetPayload<{
    include: { options: { orderBy: { sortOrder: "asc" } } };
}>;

/** CRUD пользовательских полей любой сущности портала (конструктор). */
@Injectable()
export class PortalFieldSettingsService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly sealer: FieldValueSealer
    ) {}

    private assertSensitivity(field: FieldSensitivityInput): void {
        const violation = fieldSensitivityViolation(field);
        if (violation) {
            throw new BadRequestException(violation);
        }
    }

    private async entityDefinitionId(portalId: string, entityCode: string): Promise<string> {
        const ed = await this.prisma.entityDefinition.findUnique({
            where: {
                portalId_code: { portalId, code: entityCode },
            },
        });
        if (!ed) {
            throw new NotFoundException(`Entity "${entityCode}" definition not found for portal`);
        }
        return ed.id;
    }

    async listDefinitions(
        portalId: string,
        entityCode: string
    ): Promise<MemberFieldDefinitionWithOptions[]> {
        const entityDefinitionId = await this.entityDefinitionId(portalId, entityCode);
        return this.prisma.fieldDefinition.findMany({
            where: { entityDefinitionId },
            orderBy: [{ sortOrder: "asc" }, { fieldKey: "asc" }],
            include: {
                options: { orderBy: { sortOrder: "asc" } },
            },
        });
    }

    async createDefinition(
        portalId: string,
        entityCode: string,
        dto: CreatePortalMemberFieldDto
    ): Promise<MemberFieldDefinitionWithOptions> {
        const entityDefinitionId = await this.entityDefinitionId(portalId, entityCode);
        const sensitive = dto.sensitive ?? false;
        this.assertSensitivity({
            type: dto.type,
            isSystem: false,
            sensitive,
            showInFilters: dto.showInFilters ?? false,
        });
        try {
            return await this.prisma.fieldDefinition.create({
                data: {
                    portalId,
                    entityDefinitionId,
                    fieldKey: dto.fieldKey,
                    type: dto.type,
                    label: dto.label,
                    helpText: dto.helpText ?? null,
                    isSystem: false,
                    isImmutable: false,
                    deletableByPortal: true,
                    customizableByPortal: true,
                    isMultiple: dto.isMultiple ?? false,
                    showInFilters: dto.showInFilters ?? false,
                    sensitive,
                    sortOrder: dto.sortOrder ?? 900,
                    validationJson: dto.validationJson as Prisma.InputJsonValue | undefined,
                    options:
                        dto.options && dto.options.length > 0
                            ? {
                                  create: dto.options.map((o) => ({
                                      valueKey: o.valueKey,
                                      label: o.label,
                                      color: o.color ?? null,
                                      sortOrder: o.sortOrder ?? 0,
                                  })),
                              }
                            : undefined,
                },
                include: { options: true },
            });
        } catch (e: unknown) {
            if (this.isPrismaUniqueViolation(e)) {
                throw new ConflictException(`Field key "${dto.fieldKey}" already exists`);
            }
            throw e;
        }
    }

    /**
     * Правка поля. Смена чувствительности перешифровывает все значения поля в той же транзакции
     * и под блокировкой от записи значений: флаг и вид значений в БД не расходятся. Поле,
     * ставшее чувствительным, уходит из фильтра списка.
     */
    async updateDefinition(
        portalId: string,
        entityCode: string,
        fieldKey: string,
        dto: UpdatePortalMemberFieldDto
    ) {
        const entityDefinitionId = await this.entityDefinitionId(portalId, entityCode);
        const def = await this.prisma.fieldDefinition.findUnique({
            where: {
                entityDefinitionId_fieldKey: { entityDefinitionId, fieldKey },
            },
        });
        if (!def) {
            throw new NotFoundException(`Field "${fieldKey}" not found`);
        }
        if (def.isImmutable) {
            throw new BadRequestException("Cannot modify immutable field");
        }
        if (!def.customizableByPortal && (dto.label !== undefined || dto.helpText !== undefined)) {
            throw new BadRequestException("Field is not customizable by portal");
        }

        // Переименованное клубом поле показывается его словом на всех языках
        const renamed = dto.label !== undefined && dto.label !== def.label;

        const sensitive = dto.sensitive ?? def.sensitive;
        const becameSensitive = sensitive && !def.sensitive;
        const showInFilters = dto.showInFilters ?? (becameSensitive ? false : def.showInFilters);
        this.assertSensitivity({
            type: def.type,
            isSystem: def.isSystem,
            sensitive,
            showInFilters,
        });

        const data: Prisma.FieldDefinitionUpdateInput = {
            ...(dto.label !== undefined && { label: dto.label }),
            ...(renamed && { labelI18n: Prisma.DbNull }),
            ...(dto.helpText !== undefined && { helpText: dto.helpText }),
            ...(dto.isActive !== undefined && { isActive: dto.isActive }),
            showInFilters,
            sensitive,
            ...(dto.isMultiple !== undefined && { isMultiple: dto.isMultiple }),
            ...(dto.sortOrder !== undefined && { sortOrder: dto.sortOrder }),
            ...(dto.validationJson !== undefined && {
                validationJson:
                    dto.validationJson === null
                        ? Prisma.JsonNull
                        : (dto.validationJson as Prisma.InputJsonValue),
            }),
        };

        if (sensitive === def.sensitive) {
            return this.prisma.fieldDefinition.update({
                where: { id: def.id },
                data,
                include: { options: true },
            });
        }
        return this.prisma.$transaction(
            async (tx) => {
                await lockFieldSensitivityChange(tx, entityDefinitionId);
                // флаг перечитывается под блокировкой: параллельная правка могла его уже сменить
                const current = await tx.fieldDefinition.findUniqueOrThrow({
                    where: { id: def.id },
                    select: { sensitive: true },
                });
                if (current.sensitive !== sensitive) {
                    await this.sealer.convertField(tx, def.id, sensitive);
                }
                return tx.fieldDefinition.update({
                    where: { id: def.id },
                    data,
                    include: { options: true },
                });
            },
            { timeout: FIELD_SENSITIVITY_CONVERSION.transactionTimeoutMs }
        );
    }

    async deleteDefinition(portalId: string, entityCode: string, fieldKey: string) {
        const entityDefinitionId = await this.entityDefinitionId(portalId, entityCode);
        const def = await this.prisma.fieldDefinition.findUnique({
            where: {
                entityDefinitionId_fieldKey: { entityDefinitionId, fieldKey },
            },
        });
        if (!def) {
            throw new NotFoundException(`Field "${fieldKey}" not found`);
        }
        if (def.isImmutable || !def.deletableByPortal) {
            throw new BadRequestException("Cannot delete this field");
        }

        await this.prisma.$transaction([
            this.prisma.fieldValue.deleteMany({ where: { fieldDefinitionId: def.id } }),
            this.prisma.formDefinitionItem.deleteMany({ where: { fieldDefinitionId: def.id } }),
            this.prisma.fieldOption.deleteMany({ where: { fieldDefinitionId: def.id } }),
            this.prisma.fieldDefinition.delete({ where: { id: def.id } }),
        ]);
    }

    async addFieldOption(
        portalId: string,
        entityCode: string,
        fieldKey: string,
        input: { valueKey: string; label: string; color?: string | null; sortOrder?: number }
    ): Promise<FieldOption> {
        const entityDefinitionId = await this.entityDefinitionId(portalId, entityCode);
        const def = await this.prisma.fieldDefinition.findUnique({
            where: {
                entityDefinitionId_fieldKey: { entityDefinitionId, fieldKey },
            },
        });
        if (!def) {
            throw new NotFoundException(`Field "${fieldKey}" not found`);
        }
        try {
            return await this.prisma.fieldOption.create({
                data: {
                    portalId,
                    fieldDefinitionId: def.id,
                    valueKey: input.valueKey,
                    label: input.label,
                    color: input.color ?? null,
                    sortOrder: input.sortOrder ?? 0,
                },
            });
        } catch (e: unknown) {
            if (this.isPrismaUniqueViolation(e)) {
                throw new ConflictException(`Option "${input.valueKey}" already exists`);
            }
            throw e;
        }
    }

    private isPrismaUniqueViolation(e: unknown): boolean {
        return (
            typeof e === "object" &&
            e !== null &&
            "code" in e &&
            (e as { code: string }).code === "P2002"
        );
    }
}
