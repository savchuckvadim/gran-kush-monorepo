# Backend Module Development Principles

## Purpose

This guide defines practical rules for building and evolving backend modules in `apps/api/src/modules`.
It is focused on predictability, strict typing, performance, and stable repository contracts.

## Module Boundaries

Each module must keep a clear layered structure:

- `api/` - controllers and DTOs
- `application/services/` - reusable operations of the module (queries, one aggregate)
- `application/use-cases/` - one class per complex scenario (`<scenario>.use-case.ts`, `execute()`): several
  services or modules, who-may-do-what rules, a transaction; controllers call it and hold no business rules
- `domain/` - entities and repository interfaces (contracts)
- `infrastructure/` - Prisma and other external implementations

Rule: dependencies go inward (API -> application -> domain; infrastructure implements domain contracts).

## Repository Contract Rules

1. Repository interfaces must never expose `any`.
2. Contracts must describe exactly what the service needs.
3. Use separate repository methods for different data shapes:
    - `findByEmailForAuth(...)`
    - `findProfileByUserId(...)`
    - `findByIdWithDocuments(...)`

Do not create one generic method that returns "everything".

## Relations: Production-Safe Pattern

Prisma base models (`User`, `Member`, etc. from `@prisma/client`) do not include relations by default.
Relations are part of query payload type, not base model type.

Use this pattern:

1. Define an `include` constant in infrastructure/repository.
2. Derive type from `Prisma.XGetPayload`.
3. Return that type in repository method contract.

Example pattern:

```ts
import { Prisma } from "@prisma/client";

export const memberAuthInclude = {
    user: true,
    signature: true,
} as const;

export type MemberAuthView = Prisma.MemberGetPayload<{
    include: typeof memberAuthInclude;
}>;
```

This guarantees that when `include` changes, the type is updated automatically.

## Portal in the Schema: Composite Foreign Keys

The code filters by `portalId`, the database guarantees it (TASK-822). A row of one portal cannot
reference a row of another one, even when a service forgot the check.

1. Every table that belongs to a portal has its own `portalId` — child tables included
   (`order_items`, `stages`, `field_options`). It is not inherited through a join.
2. A portal-scoped model that other models reference declares `@@unique([id, portalId])`.
3. A relation between two portal-scoped models is composite:

    ```prisma
    order   Order     @relation(fields: [orderId, portalId], references: [id, portalId], onDelete: Cascade)
    author  Employee? @relation(fields: [authorId, portalId], references: [id, portalId], onDelete: SetNull)
    ```

4. **Optional relation with `SetNull`:** Prisma generates `ON DELETE SET NULL`, which would also
   null `portal_id` and fail every delete of the parent. In the migration write the column list by
   hand: `ON DELETE SET NULL ("author_id")`. Prisma does not see the difference, so the next
   `migrate diff` stays clean. `prisma validate` prints a `SetNull` warning for each such relation —
   expected.
5. Write relation scalars (`employeeId: null`, `employeeId: id`), not nested
   `employee: { connect | disconnect }`: a nested write on a composite relation also rewrites or
   nulls `portalId`. Nested `create` under a parent is fine — the child takes the parent's portal.
6. A one-to-one relation additionally needs `@@unique([xId, portalId])` on the side that holds the key.

`test/db-constraints.e2e-spec.ts` reads the Postgres catalog and fails on a single-column key
between two portal tables and on a plain `SET NULL` over `portal_id`.

## Sensitive Fields: Values Are Ciphertext

A club may mark a custom field as sensitive (`field_definitions.sensitive`, TASK-825). Its values
in `field_values.value_json` are a ciphertext of the portal data key (`pc1.…`), bound to the
record and the field.

- Write values only through `FieldValuesService.upsertRecordFieldValues`: it seals them and takes
  the lock shared with a change of the flag.
- Code that returns all values of a record opens them with `FieldValueSealer.openRows` before
  mapping (`FieldValuesService.getRecordFieldRows`, `EntityRecordViewService`, the employee
  repository). Code that reads system fields by key (name, phone) needs nothing: system fields
  are never sensitive.
- Search, filters, exports and reports select fields with `sensitive: false`. A SQL condition on
  `value_json` of a sensitive field matches the ciphertext, not the value.
- Rules of the flag live in `entity-fields/domain/field-sensitivity.ts`.

## Classes vs Types

Use **domain classes** when business behavior/invariants are needed.
Use **type aliases** for read models and relation payloads.

Recommended:

- `Member` class for domain behavior and write flows
- `MemberAuthView` / `UserWithMemberView` as payload types for query results

Avoid creating constructor-heavy classes for relation payload wrappers.

## Service Layer Rules

1. Services consume repository contracts only.
2. Services should not build Prisma query objects directly.
3. Services should rely on scenario-specific typed methods.

If service logic needs `user.member` or `member.user`, repository contract must guarantee it by method type.

## Performance Rules (Do Not Overload Queries)

1. Prefer `select` over `include` when full relation object is not required.
2. Split heavy reads into dedicated methods.
3. Never return full relation graphs by default.
4. Keep auth methods minimal (only needed fields).

Guideline:

- Login/auth: minimum fields
- Profile page: medium shape
- Admin details: extended shape

## DTO and Storage Boundary

DTO fields named like `storagePath` must contain path/URL, not raw base64 payload.
Binary file upload and business registration must be separated:

1. Upload file to storage
2. Receive path/URL
3. Pass path/URL to member registration

This prevents DB length errors and keeps data model clean.

## Request DTO Validation

The global `ValidationPipe` runs with `whitelist` + `forbidNonWhitelisted` (`common/config/validation`, registered as `APP_PIPE`). Consequences:

1. Every `@Body()` / `@Query()` parameter is a class with `class-validator` decorators; a field without a decorator is rejected as unknown (400 `property x should not exist`).
2. **One `@Query()` DTO per handler.** Each `@Query()` DTO is validated against the whole query string, so two DTOs on one handler reject each other's fields. Merge pagination and filters: `class OrderListQueryDto extends IntersectionType(PaginationDto, OrderFilterDto) {}` and destructure in the controller.
3. Free-form maps (dynamic entity fields) are `Record<string, unknown>` with `@IsObject()`; the pipe does not descend into them.
4. Booleans from the query string need `@Transform` (`"true"` / `"false"`), not `@Type(() => Boolean)` — `Boolean("false")` is `true`.
5. Tests must not add their own `useGlobalPipes`: the pipe comes with `AppModule`.

## Type Safety Checklist for New Methods

Before merging a repository/service change:

1. No `Promise<any>` in repository contracts
2. No `any` in service critical flows
3. Query shape type derived from Prisma payload type
4. Method name reflects query shape/scope
5. Lint warnings for `no-unsafe-*` are resolved or explicitly justified

## Naming Guidelines

- Repository methods must be explicit:
    - good: `findByEmailForAuth`, `findMemberWithStatuses`
    - bad: `findByEmailWithRelations` (too broad)
- Type names must reflect use-case:
    - `UserAuthView`, `MemberProfileView`, `EmployeeAccessView`

## Migration Strategy for Existing Code

1. Replace broad methods with use-case-specific methods.
2. Introduce typed payload aliases gradually.
3. Remove `any` from interfaces first, then fix implementations.
4. Keep old method only temporarily behind deprecation comment.

---

Following these rules keeps module development predictable, typed, and scalable while controlling query cost.
