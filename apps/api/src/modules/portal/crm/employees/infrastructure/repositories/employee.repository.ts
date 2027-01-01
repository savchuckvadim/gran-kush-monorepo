import { ConflictException, Injectable } from "@nestjs/common";

import { Prisma } from "@prisma/client";

import { PrismaService } from "@common/prisma/prisma.service";
import { DomainEventPublisher, type EventsOf } from "@modules/events";
import { Employee } from "@modules/portal/crm/employees/domain/entity/employee.entity";
import {
    EmployeeFilters,
    EmployeeRepository,
    EmployeeWithProfile,
} from "@modules/portal/crm/employees/domain/repositories/employee-repository.interface";
import { FieldValueSealer } from "@modules/portal/crm/entity-fields/application/services/field-value-sealer";
import { FieldValuesService } from "@modules/portal/crm/entity-fields/application/services/field-values.service";
import { ENTITY_DEFINITION_CODES } from "@modules/portal/crm/entity-fields/constants/entity-definition-codes";

const employeeWithProfileInclude = {
    user: true,
    role: true,
    profile: {
        include: {
            fieldValues: {
                orderBy: [{ fieldDefinitionId: "asc" as const }, { valueIndex: "asc" as const }],
                include: { fieldDefinition: true },
            },
        },
    },
} as const satisfies Prisma.EmployeeInclude;

type EmployeeWithProfileRow = Prisma.EmployeeGetPayload<{
    include: typeof employeeWithProfileInclude;
}>;

function mapRow(row: EmployeeWithProfileRow): EmployeeWithProfile {
    return {
        employee: new Employee({
            id: row.id,
            userId: row.userId,
            portalId: row.portalId,
            entityRecordId: row.entityRecordId,
            email: row.user.email,
            roleId: row.roleId,
            role: {
                id: row.role.id,
                key: row.role.key,
                name: row.role.name,
                isSystem: row.role.isSystem,
                permissions: row.role.permissions,
            },
            isActive: row.isActive,
            lastLoginAt: row.lastLoginAt ?? undefined,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
        }),
        fields: row.profile.fieldValues.map((fv) => ({
            fieldKey: fv.fieldDefinition.fieldKey,
            type: fv.fieldDefinition.type,
            label: fv.fieldDefinition.label,
            labelI18n: fv.fieldDefinition.labelI18n,
            labelOverride: fv.fieldDefinition.labelOverride,
            value: fv.valueJson,
        })),
    };
}

@Injectable()
export class EmployeePrismaRepository implements EmployeeRepository {
    constructor(
        private readonly prisma: PrismaService,
        private readonly fieldValues: FieldValuesService,
        private readonly sealer: FieldValueSealer,
        private readonly events: DomainEventPublisher
    ) {}

    /** Сотрудник с анкетой; значения чувствительных полей открыты. */
    private async toProfile(row: EmployeeWithProfileRow): Promise<EmployeeWithProfile> {
        const fieldValues = await this.sealer.openRows(row.profile.fieldValues);
        return mapRow({ ...row, profile: { ...row.profile, fieldValues } });
    }

    async findByIdForPortal(id: string, portalId: string): Promise<EmployeeWithProfile | null> {
        const row = await this.prisma.employee.findFirst({
            where: { id, portalId },
            include: employeeWithProfileInclude,
        });
        return row ? this.toProfile(row) : null;
    }

    async findByUserAndPortal(
        userId: string,
        portalId: string
    ): Promise<EmployeeWithProfile | null> {
        const row = await this.prisma.employee.findUnique({
            where: { userId_portalId: { userId, portalId } },
            include: employeeWithProfileInclude,
        });
        return row ? this.toProfile(row) : null;
    }

    async findAllByPortal(
        portalId: string,
        filters?: EmployeeFilters,
        limit?: number,
        skip?: number
    ): Promise<EmployeeWithProfile[]> {
        const rows = await this.prisma.employee.findMany({
            where: this.buildPortalWhere(portalId, filters),
            take: limit,
            skip,
            include: employeeWithProfileInclude,
            orderBy: { createdAt: "desc" },
        });
        return Promise.all(rows.map((row) => this.toProfile(row)));
    }

    async countByPortal(portalId: string, filters?: EmployeeFilters): Promise<number> {
        return this.prisma.employee.count({ where: this.buildPortalWhere(portalId, filters) });
    }

    private buildPortalWhere(
        portalId: string,
        filters?: EmployeeFilters
    ): Prisma.EmployeeWhereInput {
        return {
            portalId,
            ...(filters?.roleKey !== undefined && { role: { key: filters.roleKey } }),
            ...(filters?.isActive !== undefined && { isActive: filters.isActive }),
        };
    }

    async createWithProfile(
        data: {
            userId: string;
            portalId: string;
            roleId: string;
            invitationId?: string;
            fields: Record<string, unknown>;
        },
        events?: EventsOf<EmployeeWithProfile>
    ): Promise<EmployeeWithProfile> {
        const existing = await this.prisma.employee.findUnique({
            where: { userId_portalId: { userId: data.userId, portalId: data.portalId } },
            select: { id: true },
        });
        if (existing) {
            throw new ConflictException("User is already an employee of this portal");
        }

        return this.prisma.$transaction(async (tx) => {
            const def = await tx.entityDefinition.findUniqueOrThrow({
                where: {
                    portalId_code: {
                        portalId: data.portalId,
                        code: ENTITY_DEFINITION_CODES.EMPLOYEE,
                    },
                },
            });
            const record = await tx.entityRecord.create({
                data: {
                    portalId: data.portalId,
                    entityDefinitionId: def.id,
                },
            });
            const employee = await tx.employee.create({
                data: {
                    userId: data.userId,
                    portalId: data.portalId,
                    entityRecordId: record.id,
                    roleId: data.roleId,
                    invitationId: data.invitationId ?? null,
                },
            });
            await this.fieldValues.upsertRecordFieldValues(
                data.portalId,
                ENTITY_DEFINITION_CODES.EMPLOYEE,
                record.id,
                data.fields,
                tx
            );
            const created = await this.toProfile(
                await tx.employee.findUniqueOrThrow({
                    where: { id: employee.id },
                    include: employeeWithProfileInclude,
                })
            );
            if (events) await this.events.publishMany(tx, events(created));
            return created;
        });
    }

    async updateBridge(
        id: string,
        data: Partial<{
            roleId: string;
            isActive: boolean;
            lastLoginAt: Date;
        }>,
        events?: EventsOf<EmployeeWithProfile>
    ): Promise<EmployeeWithProfile> {
        if (!events) {
            return this.toProfile(
                await this.prisma.employee.update({
                    where: { id },
                    data,
                    include: employeeWithProfileInclude,
                })
            );
        }
        return this.prisma.$transaction(async (tx) => {
            const updated = await this.toProfile(
                await tx.employee.update({
                    where: { id },
                    data,
                    include: employeeWithProfileInclude,
                })
            );
            await this.events.publishMany(tx, events(updated));
            return updated;
        });
    }

    async updateProfileFields(
        id: string,
        portalId: string,
        fields: Record<string, unknown>
    ): Promise<EmployeeWithProfile> {
        const row = await this.prisma.$transaction(async (tx) => {
            const employee = await tx.employee.findFirstOrThrow({
                where: { id, portalId },
                select: { entityRecordId: true },
            });
            await this.fieldValues.upsertRecordFieldValues(
                portalId,
                ENTITY_DEFINITION_CODES.EMPLOYEE,
                employee.entityRecordId,
                fields,
                tx
            );
            return tx.employee.findUniqueOrThrow({
                where: { id },
                include: employeeWithProfileInclude,
            });
        });
        return this.toProfile(row);
    }
}
