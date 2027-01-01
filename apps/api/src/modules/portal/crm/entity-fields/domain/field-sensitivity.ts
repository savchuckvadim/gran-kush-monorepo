/** Типы, у которых в значении лежит ссылка на файл или другую запись: шифровать в них нечего. */
const NOT_SEALABLE_TYPES: ReadonlySet<string> = new Set([
    "file",
    "signature",
    "document",
    "relation",
]);

export interface FieldSensitivityInput {
    type: string;
    isSystem: boolean;
    sensitive: boolean;
    showInFilters: boolean;
}

/**
 * Правила чувствительного поля (TASK-825). Его значения лежат в БД шифртекстом ключа портала,
 * поэтому по нему нельзя ни искать, ни фильтровать, ни выгружать его.
 *
 * - Системные поля (имя, телефон, отметки согласий) остаются открытыми: по ним ищут участника,
 *   строят списки и проверяют правила клуба.
 * - Файл, подпись, документ и связь чувствительными не бывают: в значении у них ссылка.
 * - Чувствительное поле не стоит в фильтре списка.
 *
 * Возвращает причину отказа или `null`, когда поле правилам отвечает.
 */
export const fieldSensitivityViolation = (field: FieldSensitivityInput): string | null => {
    if (!field.sensitive) {
        return null;
    }
    if (field.isSystem) {
        return "System field cannot be sensitive";
    }
    if (NOT_SEALABLE_TYPES.has(field.type)) {
        return `Field of type "${field.type}" cannot be sensitive`;
    }
    if (field.showInFilters) {
        return "Sensitive field cannot be used in filters";
    }
    return null;
};
