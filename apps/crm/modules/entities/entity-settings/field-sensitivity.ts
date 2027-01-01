/** Types whose value is a link to a file or another record: there is nothing to encrypt. */
const NOT_SENSITIVE_TYPES: ReadonlySet<string> = new Set([
    "file",
    "signature",
    "document",
    "relation",
]);

/**
 * Whether the club may mark the field as sensitive (values encrypted, no search and no filters).
 * Mirrors the API rule: system fields and file-like types stay open.
 */
export const canBeSensitive = (field: { type: string; isSystem?: boolean }): boolean =>
    !field.isSystem && !NOT_SENSITIVE_TYPES.has(field.type);
