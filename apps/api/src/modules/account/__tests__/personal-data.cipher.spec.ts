import type { ConfigService } from "@nestjs/config";

import { EncryptionService } from "@encryption/application/services/encryption.service";

import { PersonalDataCipher, SEALED_PREFIX } from "../application/services/personal-data.cipher";

const cipherWithKey = (keyHex: string) =>
    new PersonalDataCipher(
        new EncryptionService({ get: () => keyHex } as unknown as ConfigService)
    );

describe("PersonalDataCipher", () => {
    const cipher = cipherWithKey("ab".repeat(32));

    it("шифрует и расшифровывает; шифртекст не содержит значения", () => {
        const sealed = cipher.seal("+34 600 000 000");

        expect(sealed?.startsWith(SEALED_PREFIX)).toBe(true);
        expect(sealed).not.toContain("600");
        expect(cipher.open(sealed)).toBe("+34 600 000 000");
    });

    it("одно и то же значение шифруется по-разному: по шифртексту не найти совпадений", () => {
        expect(cipher.seal("1990-05-10")).not.toBe(cipher.seal("1990-05-10"));
    });

    it("пустое значение остаётся пустым", () => {
        expect(cipher.seal(null)).toBeNull();
        expect(cipher.seal(undefined)).toBeNull();
        expect(cipher.seal("")).toBeNull();
        expect(cipher.open(null)).toBeNull();
    });

    it("открытое значение, записанное до шифрования, читается как есть", () => {
        expect(cipher.isSealed("Calle Mayor 1")).toBe(false);
        expect(cipher.open("Calle Mayor 1")).toBe("Calle Mayor 1");
    });

    it("значение, зашифрованное другим ключом, читается как отсутствующее, а не роняет запрос", () => {
        const sealed = cipherWithKey("cd".repeat(32)).seal("Calle Mayor 1");

        expect(cipher.open(sealed)).toBeNull();
    });
});
