import type { AccountProfile } from "../account-profile";

export abstract class AccountProfileRepository {
    /** Профиль аккаунта; `null`, если человек его ещё не заполнял. */
    abstract find(userId: string): Promise<AccountProfile | null>;

    abstract save(userId: string, profile: AccountProfile): Promise<AccountProfile>;

    /**
     * Зашифровать телефон, адрес и дату рождения, записанные открытым текстом до TASK-824.
     * Возвращает число обновлённых профилей; уже зашифрованные не трогает.
     */
    abstract sealLegacy(): Promise<number>;
}
