/**
 * A bokslutsdisposition is posted once, also when two requests post it at
 * once: a double click on Bokför, two tabs. POST bokslutsdispositioner
 * computes each disposition from the year's ledger as it reads it and then
 * posts it, in requests of their own. Before refuse_second_year_end_disposition
 * (migration 20261221150100) two requests that read the ledger before either
 * posted each posted the disposition: the periodiseringsfond provisioned
 * twice, the särskild löneskatt booked twice. Now each names what it was
 * computed from (source_id: the year and the dispositions it held), and
 * the second is refused where it posts, with nothing posted and
 * no voucher number drawn. A disposition computed after another was posted
 * names another source and posts.
 *
 * Over a real PostgREST and Postgres.
 */
import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const route = vi.hoisted(() => ({
  clients: new Map<string, unknown>(),
  userId: "",
  companyId: "",
}));

vi.mock("@/lib/api/with-route-context", async () => {
  const { createLogger } = await import("@/lib/logger");
  return {
    withRouteContext:
      (
        _operation: string,
        handler: (
          request: Request,
          ctx: unknown,
          params: unknown,
        ) => Promise<Response>,
      ) =>
      (request: Request, params: unknown) =>
        handler(
          request,
          {
            user: { id: route.userId },
            userId: route.userId,
            supabase: route.clients.get(request.headers.get("x-client") ?? ""),
            companyId: route.companyId,
            log: createLogger("year-end-disposition-posted-once"),
            requestId: "req-disposition",
          },
          params,
        ),
  };
});

import { POST } from "@/app/api/bookkeeping/fiscal-periods/[id]/bokslutsdispositioner/route";
import { whenInitialized } from "@/lib/initialized";
import { insertFiscalPeriod, seedCompany } from "@/tests/pg/fixtures";
import { getPool } from "@/tests/pg/setup";
import { createToolPgClient } from "./client";

const previousPostingEvents = process.env.POSTING_EVENTS;

beforeAll(async () => {
  // As production posts: every verifikat linked to the business event it books.
  process.env.POSTING_EVENTS = "strict";
  await whenInitialized();
}, 180_000);

afterAll(() => {
  if (previousPostingEvents === undefined) delete process.env.POSTING_EVENTS;
  else process.env.POSTING_EVENTS = previousPostingEvents;
});

interface Company {
  userId: string;
  companyId: string;
  /** 2025, ended: the year the dispositions are for. */
  year: string;
}

let voucherNumber = 0;

/** A verifikat of the year as it stands in the ledger, written directly. */
async function book(
  company: Company,
  lines: Array<[string, number, number]>,
  entryDate: string,
): Promise<void> {
  const id = randomUUID();
  const connection = await getPool().connect();
  try {
    await connection.query("BEGIN");
    await connection.query(
      `INSERT INTO public.journal_entries
         (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series, entry_date, description, source_type, status)
       VALUES ($1, $2, $3, $4, $5, 'A', $6, 'Försäljning, löner och pension', 'manual', 'posted')`,
      [
        id,
        company.userId,
        company.companyId,
        company.year,
        (voucherNumber += 1),
        entryDate,
      ],
    );
    for (const [account, debit, credit] of lines) {
      await connection.query(
        `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount)
         VALUES ($1, $2, $3, $4)`,
        [id, account, debit, credit],
      );
    }
    await connection.query("COMMIT");
  } catch (error) {
    await connection.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
}

/** An aktiebolag whose 2025 has a result of 150 000 kr, 50 000 kr of it pension costs. */
async function company(): Promise<Company> {
  const seed = await seedCompany();
  const year = await insertFiscalPeriod({
    userId: seed.userId,
    companyId: seed.companyId,
    periodStart: "2025-01-01",
    periodEnd: "2025-12-31",
    name: "2025",
  });
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, company_name, entity_type)
     VALUES ($1, $2, 'Bokslut AB', 'aktiebolag')`,
    [seed.userId, seed.companyId],
  );
  const company = { userId: seed.userId, companyId: seed.companyId, year };
  // Numbered from 1 in each company's year, without a gap.
  voucherNumber = 0;
  await book(
    company,
    [
      ["1930", 300_000, 0],
      ["3001", 0, 300_000],
    ],
    "2025-06-01",
  );
  await book(
    company,
    [
      ["5010", 100_000, 0],
      ["1930", 0, 100_000],
    ],
    "2025-06-02",
  );
  await book(
    company,
    [
      ["7411", 50_000, 0],
      ["1930", 0, 50_000],
    ],
    "2025-06-03",
  );
  return company;
}

/** The dispositions posted for the year, in order, with their amounts. */
async function dispositions(company: Company) {
  const { rows } = await getPool().query<{
    description: string;
    status: string;
    amount: string;
  }>(
    `SELECT je.description, je.status,
            (SELECT sum(l.debit_amount) FROM public.journal_entry_lines l WHERE l.journal_entry_id = je.id)::text AS amount
       FROM public.journal_entries je
      WHERE je.company_id = $1 AND je.source_type = 'year_end' AND je.status <> 'cancelled'
      ORDER BY je.voucher_number, je.created_at`,
    [company.companyId],
  );
  return rows.map((row) => ({ ...row, amount: Number(row.amount) }));
}

function stop() {
  let reach!: () => void;
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let passed = false;
  return {
    reached,
    release,
    wait: async () => {
      if (passed) return;
      passed = true;
      reach();
      await released;
    },
  };
}

function settle<T>(promise: Promise<T>) {
  return promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
}

async function post(company: Company, client: string, items: unknown[]) {
  route.userId = company.userId;
  route.companyId = company.companyId;
  const response = await POST(
    new Request("http://localhost/api", {
      method: "POST",
      headers: { "x-client": client, "content-type": "application/json" },
      body: JSON.stringify({ items }),
    }) as never,
    { params: Promise.resolve({ id: company.year }) } as never,
  );
  return {
    status: response.status,
    body: (await response.json()) as { error?: { code?: string } },
  };
}

/**
 * Two POSTs of the same items, each held at its first write until both have
 * read the ledger and computed what they post: the two requests at once.
 */
async function twoAtOnce(company: Company, items: unknown[]) {
  const held = [0, 1].map((i) => {
    const write = stop();
    route.clients.set(
      String(i),
      createToolPgClient({
        beforeRequest: async (method, url) => {
          if (method === "POST" && new URL(url).pathname === "/journal_entries")
            await write.wait();
        },
      }) as SupabaseClient,
    );
    return write;
  });
  const runs = held.map((_, i) => settle(post(company, String(i), items)));
  await Promise.all(
    held.map((write, i) =>
      Promise.race([
        write.reached,
        runs[i]!.then((outcome) => {
          throw new Error(
            `request ${i} settled before it wrote: ${JSON.stringify(outcome)}`,
          );
        }),
      ]),
    ),
  );
  for (const write of held) write.release();
  const outcomes = await Promise.all(runs);
  return outcomes
    .map((outcome) =>
      outcome.ok
        ? outcome.value.status === 200
          ? "200"
          : `${outcome.value.status} ${outcome.value.body.error?.code}`
        : String(outcome.error),
    )
    .sort();
}

describe("a bokslutsdisposition, posted once for two requests at once", () => {
  it("the avsättning to periodiseringsfond: one posts, the other answers 409 with nothing posted", async () => {
    const c = await company();

    expect(
      await twoAtOnce(c, [{ kind: "periodiseringsfond_avsattning" }]),
    ).toEqual(["200", "409 YEAR_END_DISPOSITION_ALREADY_POSTED"]);

    const posted = await dispositions(c);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ status: "posted" });
    expect(posted[0]!.description).toMatch(
      /^Bokslutsdisposition: Avsättning till periodiseringsfond/,
    );
  });

  it("the särskild löneskatt: one posts, the other answers 409 with nothing posted", async () => {
    const c = await company();

    expect(await twoAtOnce(c, [{ kind: "sarskild_loneskatt" }])).toEqual([
      "200",
      "409 YEAR_END_DISPOSITION_ALREADY_POSTED",
    ]);

    expect(await dispositions(c)).toEqual([
      {
        description:
          "Bokslutsdisposition: Särskild löneskatt på pensionskostnader (24,26 %)",
        status: "posted",
        amount: 12_130,
      },
    ]);
  });

  it("one computed after another was posted names another source and posts: a top-up, another kind", async () => {
    const c = await company();
    route.clients.set("plain", createToolPgClient() as SupabaseClient);

    expect(
      (await post(c, "plain", [{ kind: "sarskild_loneskatt" }])).status,
    ).toBe(200);
    // More pension costs after the first: the särskild löneskatt on the gap.
    await book(
      c,
      [
        ["7411", 20_000, 0],
        ["1930", 0, 20_000],
      ],
      "2025-11-30",
    );
    expect(
      (await post(c, "plain", [{ kind: "sarskild_loneskatt" }])).status,
    ).toBe(200);
    expect(
      (await post(c, "plain", [{ kind: "periodiseringsfond_avsattning" }]))
        .status,
    ).toBe(200);

    const posted = await dispositions(c);
    expect(posted.map((entry) => [entry.status, entry.amount])).toEqual([
      ["posted", 12_130],
      ["posted", 4_852],
      ["posted", posted[2]!.amount],
    ]);
    expect(posted[2]!.description).toMatch(
      /^Bokslutsdisposition: Avsättning till periodiseringsfond/,
    );
  });
});
