import type { ConfigService } from "@nestjs/config";

import { EncryptionService } from "@encryption/application/services/encryption.service";
import { PortalCipherService } from "@encryption/application/services/portal-cipher.service";
import {
    PortalDataKeyRepository,
    type StoredPortalDataKey,
} from "@encryption/domain/portal-data-key.repository";

import { FieldValueSealer } from "@modules/portal/crm/entity-fields/application/services/field-value-sealer";
import { fieldSensitivityViolation } from "@modules/portal/crm/entity-fields/domain/field-sensitivity";

class MemoryKeys extends PortalDataKeyRepository {
    private readonly rows = new Map<string, StoredPortalDataKey>();

    findLatest(portalId: string, purpose: string): Promise<StoredPortalDataKey | null> {
        return Promise.resolve(this.rows.get(`${portalId}:${purpose}`) ?? null);
    }

    findVersion(portalId: string, purpose: string, version: number) {
        const row = this.rows.get(`${portalId}:${purpose}`);
        return Promise.resolve(row && row.version === version ? row : null);
    }

    createFirstIfMissing(portalId: string, purpose: string, key: StoredPortalDataKey) {
        const id = `${portalId}:${purpose}`;
        if (!this.rows.has(id)) this.rows.set(id, key);
        return Promise.resolve();
    }
}

const sealer = () =>
    new FieldValueSealer(
        new PortalCipherService(
            new EncryptionService({ get: () => "ab".repeat(32) } as unknown as ConfigService),
            new MemoryKeys()
        )
    );

const place = { portalId: "p1", entityRecordId: "r1", fieldDefinitionId: "f1" };

describe("FieldValueSealer", () => {
    it("запечатывает значение любого JSON-типа и открывает его обратно", async () => {
        const values = sealer();
        for (const value of ["аллергия", 42, true, ["a", "b"]]) {
            const sealed = await values.seal(place, value);
            expect(sealed.startsWith("pc1.")).toBe(true);
            await expect(values.open(place, sealed)).resolves.toEqual(value);
        }
    });

    it("шифртекст не открывается в другой записи, другом поле и другом клубе", async () => {
        const values = sealer();
        const sealed = await values.seal(place, "secret");
        for (const other of [
            { ...place, entityRecordId: "r2" },
            { ...place, fieldDefinitionId: "f2" },
            { ...place, portalId: "p2" },
        ]) {
            await expect(values.open(other, sealed)).rejects.toThrow();
        }
    });

    it("открытое значение отдаёт как есть", async () => {
        await expect(sealer().open(place, "chess")).resolves.toBe("chess");
        await expect(sealer().open(place, 7)).resolves.toBe(7);
    });

    it("openRows открывает только строки чувствительных полей", async () => {
        const values = sealer();
        const sealed = await values.seal(place, "secret");
        const rows = await values.openRows([
            { ...place, valueJson: sealed, fieldDefinition: { sensitive: true } },
            { ...place, valueJson: sealed, fieldDefinition: { sensitive: false } },
        ]);
        expect(rows.map((row) => row.valueJson)).toEqual(["secret", sealed]);
    });
});

describe("fieldSensitivityViolation", () => {
    const field = { type: "string", isSystem: false, sensitive: true, showInFilters: false };

    it("пропускает обычное поле клуба и любое нечувствительное", () => {
        expect(fieldSensitivityViolation(field)).toBeNull();
        expect(
            fieldSensitivityViolation({ ...field, sensitive: false, isSystem: true, type: "file" })
        ).toBeNull();
    });

    it("отказывает системному полю, ссылочным типам и полю в фильтре", () => {
        expect(fieldSensitivityViolation({ ...field, isSystem: true })).toMatch(/System field/);
        for (const type of ["file", "signature", "document", "relation"]) {
            expect(fieldSensitivityViolation({ ...field, type })).toMatch(/cannot be sensitive/);
        }
        expect(fieldSensitivityViolation({ ...field, showInFilters: true })).toMatch(/filters/);
    });
});
