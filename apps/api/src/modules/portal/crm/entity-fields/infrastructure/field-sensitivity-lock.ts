import { Prisma } from "@prisma/client";

type Tx = Prisma.TransactionClient;

const lockKey = (entityDefinitionId: string): string => `field-sensitivity:${entityDefinitionId}`;

/**
 * Блокировки смены чувствительности поля — advisory-блокировки Postgres до конца транзакции.
 * Запись значений берёт разделяемую, смена флага с перешифровкой значений — исключающую. Так
 * запись не может прочитать старый флаг и вставить значение в старом виде после перешифровки:
 * при включённом флаге в БД лежит только шифртекст, при выключенном — только открытые значения.
 */
export const lockFieldValuesWrite = async (tx: Tx, entityDefinitionId: string): Promise<void> => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${lockKey(entityDefinitionId)}, 0))`;
};

export const lockFieldSensitivityChange = async (
    tx: Tx,
    entityDefinitionId: string
): Promise<void> => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey(entityDefinitionId)}, 0))`;
};
