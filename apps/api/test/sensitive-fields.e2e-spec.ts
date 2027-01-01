import { INestApplication } from "@nestjs/common";
import { Test, TestingModule } from "@nestjs/testing";

import cookieParser from "cookie-parser";
import request from "supertest";

import { AppModule } from "../src/app.module";
import { PrismaService } from "../src/common/prisma/prisma.service";

jest.setTimeout(120_000);

const suffix = Date.now().toString(36);
const PASSWORD = "Password123";
const ENTITY_CODE = "sf_suppliers";
const SECRET = "allergy-penicillin";

const cookieHeader = (res: request.Response): string => {
    const raw = res.headers["set-cookie"];
    const cookies: string[] = Array.isArray(raw) ? raw : raw ? [raw] : [];
    return cookies.map((c) => c.split(";")[0]).join("; ");
};

type FieldView = { fieldKey: string; value: unknown };

/** Статус ответа; при расхождении в ошибке видно тело. */
const expectStatus = (res: request.Response, status: number): void => {
    if (res.status !== status) {
        throw new Error(`expected ${status}, got ${res.status}: ${JSON.stringify(res.body)}`);
    }
};

/**
 * Чувствительные поля анкеты (TASK-825): значение в БД — шифртекст ключа портала, API отдаёт его
 * открытым, поиск и фильтры поле пропускают, смена флага перешифровывает уже записанные значения.
 */
describe("Sensitive fields (e2e)", () => {
    let app: INestApplication;
    let prisma: PrismaService;

    const slug = `sens-${suffix}`;
    let cookies = "";
    let memberId = "";

    const emailOf = (name: string) => `${name}-${suffix}@test.local`;
    const http = (method: "get" | "post" | "patch", url: string) =>
        request(app.getHttpServer())[method](url).set("Cookie", cookies).set("X-Portal-Slug", slug);

    const memberFields = "/crm/settings/entities/member/fields";

    /** Значения поля, как они лежат в `field_values`. */
    const stored = async (entityCode: string, fieldKey: string): Promise<unknown[]> => {
        const rows = await prisma.fieldValue.findMany({
            where: {
                portal: { name: slug },
                fieldDefinition: { fieldKey, entityDefinition: { code: entityCode } },
            },
            select: { valueJson: true },
            orderBy: { valueIndex: "asc" },
        });
        return rows.map((row) => row.valueJson);
    };

    const valueOf = (fields: FieldView[], fieldKey: string): unknown =>
        fields.find((field) => field.fieldKey === fieldKey)?.value;

    const memberCard = async (): Promise<FieldView[]> => {
        const res = await http("get", `/crm/members/${memberId}`);
        expect(res.status).toBe(200);
        return (res.body as { fields: FieldView[] }).fields;
    };

    const memberList = (query: Record<string, string>) =>
        http("get", "/crm/members").query({ limit: 100, ...query });

    beforeAll(async () => {
        const moduleFixture: TestingModule = await Test.createTestingModule({
            imports: [AppModule],
        }).compile();

        app = moduleFixture.createNestApplication();
        app.use(cookieParser());
        await app.init();
        prisma = app.get(PrismaService);

        const registered = await request(app.getHttpServer())
            .post("/platform/portals/register")
            .send({
                name: slug,
                displayName: "Sensitive fields",
                email: emailOf("owner"),
                password: PASSWORD,
                ownerName: "Owner",
                acceptTerms: true,
            });
        expect(registered.status).toBe(201);
        cookies = cookieHeader(registered);

        for (const body of [
            { fieldKey: "health_note", type: "text", label: "Health note", sensitive: true },
            { fieldKey: "hobby", type: "string", label: "Hobby" },
            {
                fieldKey: "blood_types",
                type: "multi_select",
                label: "Blood",
                isMultiple: true,
                options: ["a_plus", "zero"].map((valueKey) => ({ valueKey, label: valueKey })),
            },
        ]) {
            expectStatus(await http("post", memberFields).send(body), 201);
        }

        const created = await http("post", "/crm/members").send({
            email: emailOf("ana"),
            fields: { first_name: "Ana", last_name: "García" },
        });
        expect(created.status).toBe(201);
        memberId = (created.body as { memberId: string }).memberId;

        const patched = await http("patch", `/crm/members/${memberId}`).send({
            fields: { health_note: SECRET, hobby: "chess", blood_types: ["a_plus", "zero"] },
        });
        expectStatus(patched, 200);
    });

    afterAll(async () => {
        await prisma.portal.deleteMany({ where: { name: slug } });
        await prisma.user.deleteMany({ where: { email: { endsWith: `${suffix}@test.local` } } });
        await app.close();
    });

    describe("storage and reading", () => {
        it("keeps the value as a portal ciphertext and returns it open", async () => {
            const [value] = await stored("member", "health_note");
            expect(typeof value).toBe("string");
            expect(value as string).toMatch(/^pc1\./);
            expect(value as string).not.toContain("allergy");

            expect(await stored("member", "hobby")).toEqual(["chess"]);
            const fields = await memberCard();
            expect(valueOf(fields, "health_note")).toBe(SECRET);
            expect(valueOf(fields, "hobby")).toBe("chess");
        });
    });

    describe("search and filters", () => {
        it("does not find a member by the value of a sensitive field", async () => {
            const bySecret = await memberList({ q: "allergy" });
            expect(bySecret.status).toBe(200);
            expect((bySecret.body as { total: number }).total).toBe(0);

            // по шифртексту тоже: иначе поиск перебирал бы его по символам
            const byCiphertext = await memberList({ q: "pc1" });
            expect((byCiphertext.body as { total: number }).total).toBe(0);

            const byHobby = await memberList({ q: "chess" });
            expect((byHobby.body as { total: number }).total).toBe(1);
        });

        it("rejects a filter condition on a sensitive field and hides it from filter fields", async () => {
            const res = await memberList({
                filter: JSON.stringify([{ field: "health_note", op: "contains", value: "a" }]),
            });
            expect(res.status).toBe(400);

            const filterFields = await http("get", "/crm/settings/entities/member/filter-fields");
            expect(filterFields.status).toBe(200);
            const keys = (filterFields.body as { fieldKey: string }[]).map((f) => f.fieldKey);
            expect(keys).toContain("hobby");
            expect(keys).not.toContain("health_note");
        });
    });

    describe("rules", () => {
        it("refuses system fields, file-like types and a sensitive field in filters", async () => {
            const system = await http("patch", `${memberFields}/first_name`).send({
                sensitive: true,
            });
            expect(system.status).toBe(400);

            const file = await http("post", memberFields).send({
                fieldKey: "scan",
                type: "file",
                label: "Scan",
                sensitive: true,
            });
            expect(file.status).toBe(400);

            const filtered = await http("post", memberFields).send({
                fieldKey: "diagnosis",
                type: "string",
                label: "Diagnosis",
                sensitive: true,
                showInFilters: true,
            });
            expect(filtered.status).toBe(400);

            const back = await http("patch", `${memberFields}/health_note`).send({
                showInFilters: true,
            });
            expect(back.status).toBe(400);
        });
    });

    describe("changing the flag", () => {
        it("encrypts the stored values when the flag is turned on, takes the field out of filters", async () => {
            expect(
                (await http("patch", `${memberFields}/hobby`).send({ showInFilters: true })).status
            ).toBe(200);

            const on = await http("patch", `${memberFields}/hobby`).send({ sensitive: true });
            expect(on.status).toBe(200);
            expect(on.body).toMatchObject({ sensitive: true, showInFilters: false });

            const [value] = await stored("member", "hobby");
            expect(value as string).toMatch(/^pc1\./);
            expect(valueOf(await memberCard(), "hobby")).toBe("chess");
            expect(((await memberList({ q: "chess" })).body as { total: number }).total).toBe(0);
        });

        it("decrypts them when the flag is turned off; a repeated request changes nothing", async () => {
            for (let attempt = 0; attempt < 2; attempt += 1) {
                const off = await http("patch", `${memberFields}/hobby`).send({ sensitive: false });
                expect(off.status).toBe(200);
                expect(await stored("member", "hobby")).toEqual(["chess"]);
            }
            expect(valueOf(await memberCard(), "hobby")).toBe("chess");
            expect(((await memberList({ q: "chess" })).body as { total: number }).total).toBe(1);
        });

        it("converts every value of a multiple field", async () => {
            const on = await http("patch", `${memberFields}/blood_types`).send({ sensitive: true });
            expect(on.status).toBe(200);

            const values = await stored("member", "blood_types");
            expect(values).toHaveLength(2);
            for (const value of values) {
                expect(value as string).toMatch(/^pc1\./);
            }
            expect(valueOf(await memberCard(), "blood_types")).toEqual(["a_plus", "zero"]);
        });
    });

    describe("other entities", () => {
        it("smart-process record: sealed in the database, open in the card and the list", async () => {
            expect([200, 201]).toContain(
                (await http("post", "/crm/entities").send({ code: ENTITY_CODE, name: "Suppliers" }))
                    .status
            );
            const field = await http("post", `/crm/settings/entities/${ENTITY_CODE}/fields`).send({
                fieldKey: "bank_account",
                type: "string",
                label: "Bank account",
                sensitive: true,
            });
            expect(field.status).toBe(201);

            const created = await http("post", `/crm/entities/${ENTITY_CODE}/records`).send({
                fields: { title: "Acme" },
            });
            expect([200, 201]).toContain(created.status);
            const recordId = (created.body as { id: string }).id;
            const patched = await http(
                "patch",
                `/crm/entities/${ENTITY_CODE}/records/${recordId}`
            ).send({ fields: { bank_account: "ES9121000418450200051332" } });
            expect(patched.status).toBe(200);
            expect(valueOf((patched.body as { fields: FieldView[] }).fields, "bank_account")).toBe(
                "ES9121000418450200051332"
            );

            const [value] = await stored(ENTITY_CODE, "bank_account");
            expect(value as string).toMatch(/^pc1\./);

            const list = await http("get", `/crm/entities/${ENTITY_CODE}/records`);
            expect(list.status).toBe(200);
            const [item] = (list.body as { items: { fields: FieldView[] }[] }).items;
            expect(valueOf(item.fields, "bank_account")).toBe("ES9121000418450200051332");

            const search = await http("get", `/crm/entities/${ENTITY_CODE}/records`).query({
                q: "ES9121",
            });
            expect((search.body as { items: unknown[] }).items).toHaveLength(0);
        });

        it("employee profile: sealed in the database, open in the employee card", async () => {
            const field = await http("post", "/crm/settings/entities/employee/fields").send({
                fieldKey: "iban",
                type: "string",
                label: "IBAN",
                sensitive: true,
            });
            expect(field.status).toBe(201);

            // свою карточку владелец этим маршрутом не правит — нужен другой сотрудник
            const created = await http("post", "/crm/employees").send({
                email: emailOf("eva"),
                role: "employee",
                fields: { first_name: "Eva" },
            });
            expectStatus(created, 201);
            const employeeId = (created.body as { employeeId: string }).employeeId;

            const patched = await http("patch", `/crm/employees/${employeeId}`).send({
                fields: { iban: "ES7620770024003102575766" },
            });
            expectStatus(patched, 200);

            const [value] = await stored("employee", "iban");
            expect(value as string).toMatch(/^pc1\./);

            const card = await http("get", `/crm/employees/${employeeId}`);
            expect(card.status).toBe(200);
            expect(valueOf((card.body as { fields: FieldView[] }).fields, "iban")).toBe(
                "ES7620770024003102575766"
            );
        });
    });
});
