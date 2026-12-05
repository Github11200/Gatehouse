import { beforeAll, describe, expect, it } from "vitest";
import { buyTickets, order, pay, setupEvent, type TicketTypeInput } from "./fixtures.js";
import { register, type TestApp } from "./helpers.js";

const configuredBase = process.env["BASE_URL"];
const liveUrl = (/^https?:\/\//i.test(configuredBase ?? "") ? configuredBase! : "http://localhost:8080").replace(/\/+$/, "");
const reachable = await fetch(`${liveUrl}/api/health`, { signal: AbortSignal.timeout(1500) })
  .then((r) => r.status === 200)
  .catch(() => false);

function makeLiveApp(): TestApp {
  const api: TestApp["api"] = async (method, path, opts = {}) => {
    const headers: Record<string, string> = { ...opts.headers };
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    let body: string | undefined;
    if (opts.body !== undefined) {
      headers["content-type"] ??= "application/json";
      body = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
    }
    const response = await fetch(liveUrl + path, { method, headers, body });
    const text = await response.text();
    let parsed: any = text;
    try { parsed = text ? JSON.parse(text) : null; } catch { /* retain non-JSON response */ }
    return { status: response.status, body: parsed, headers: response.headers };
  };
  return { url: liveUrl, api } as TestApp;
}

function statuses(responses: { status: number }[]) {
  return responses.map((response) => response.status).sort((a, b) => a - b);
}

describe.skipIf(!reachable)("live concurrency checks", () => {
  let t: TestApp;

  beforeAll(async () => { t = makeLiveApp(); });

  it("prevents oversells, double payments and duplicate check-ins and balances the ledger", async () => {
    const findings: { check: string; request: unknown; response: unknown }[] = [];
    let checks = 0;
    const verify = (check: string, passed: boolean, request: unknown, response: unknown) => {
      checks++;
      if (!passed) findings.push({ check, request, response });
    };
    const fixture = await setupEvent(t, [
      { name: "Scarce", quantity: 10, price_cents: 2500, max_per_order: 10 },
      { name: "Pay Race", quantity: 10, price_cents: 2500, max_per_order: 10 },
      { name: "Check-in Race", quantity: 10, price_cents: 2500, max_per_order: 10 },
    ]);
    const [scarce, payType, checkinType] = fixture.ticketTypes;
    const item = (ticketTypeId: string, quantity: number) => ({ items: [{ ticket_type_id: ticketTypeId, quantity }] });
    const buyerList = await Promise.all(Array.from({ length: 50 }, () => register(t, "Concurrent Buyer")));

    const scarceOrders = await Promise.all(buyerList.map((buyer, i) =>
      order(t, buyer.token, fixture.eventId, [{ ticket_type_id: scarce!.id, quantity: 1 }], `concurrency-a-${i}`)));
    const orderRequest = {
      method: "POST",
      path: `/api/events/${fixture.eventId}/orders`,
      headers: { authorization: "Bearer <50 distinct buyer tokens>", "Idempotency-Key": "concurrency-a-{buyer-index}" },
      body: item(scarce!.id, 1),
    };
    verify("A: exactly 10 of 50 one-ticket orders succeed", scarceOrders.filter((r) => r.status === 201).length === 10
      && scarceOrders.filter((r) => r.status === 409).length === 40, orderRequest,
    scarceOrders.map((r) => ({ status: r.status, body: r.body })));
    verify("A: every rejected order is sold_out", scarceOrders.filter((r) => r.status === 409)
      .every((r) => r.body?.error?.code === "sold_out"), orderRequest,
    scarceOrders.filter((r) => r.status === 409).map((r) => ({ status: r.status, body: r.body })));
    const remaining = await t.api("GET", `/api/events/${fixture.eventId}`);
    const remainingCount = remaining.body?.ticket_types?.find((tt: { id: string }) => tt.id === scarce!.id)?.remaining;
    verify("A: remaining inventory is zero", remainingCount === 0,
      { method: "GET", path: `/api/events/${fixture.eventId}`, headers: {}, body: undefined },
      { status: remaining.status, body: remaining.body });

    const winners = scarceOrders.flatMap((response, i) => response.status === 201
      ? [{ buyer: buyerList[i]!, orderId: response.body.order.id, total: response.body.order.total_cents }]
      : []);
    const paidScarce = await Promise.all(winners.map((winner) => pay(t, winner.buyer.token, winner.orderId)));
    const paidScarceTickets = paidScarce.reduce((sum, response) => sum + (response.body?.tickets?.length ?? 0), 0);
    const payARequest = winners.map((winner) => ({
      method: "POST", path: `/api/orders/${winner.orderId}/pay`,
      headers: { authorization: "Bearer <winning buyer token>" }, body: { card_number: "4242424242424242" },
    }));
    verify("A: all successful orders pay", paidScarce.length === 10 && paidScarce.every((r) => r.status === 200),
      payARequest, paidScarce.map((r) => ({ status: r.status, body: r.body })));
    verify("A: exactly 10 tickets are issued after payment", paidScarceTickets === 10,
      payARequest, paidScarce.map((r) => ({ status: r.status, tickets: r.body?.tickets?.length })));

    const payBuyer = await register(t, "Pay Race Buyer");
    const pending = await order(t, payBuyer.token, fixture.eventId, [{ ticket_type_id: payType!.id, quantity: 3 }], "concurrency-b-pending");
    const pendingOrderId = pending.body?.order?.id;
    verify("B: the race starts with one pending order", pending.status === 201 && pending.body.order.status === "pending",
      { method: "POST", path: `/api/events/${fixture.eventId}/orders`, headers: { authorization: "Bearer <pay buyer>", "Idempotency-Key": "concurrency-b-pending" }, body: item(payType!.id, 3) },
      { status: pending.status, body: pending.body });
    const payRace = pendingOrderId
      ? await Promise.all(Array.from({ length: 20 }, () => pay(t, payBuyer.token, pendingOrderId)))
      : [];
    const payRequest = {
      method: "POST", path: `/api/orders/${pendingOrderId ?? "<missing-order-id>"}/pay`,
      headers: { authorization: "Bearer <pay buyer>" }, body: { card_number: "4242424242424242" },
    };
    verify("B: exactly one of 20 concurrent payments succeeds", payRace.filter((r) => r.status === 200).length === 1
      && payRace.filter((r) => r.status === 409).length === 19, payRequest,
    payRace.map((r) => ({ status: r.status, body: r.body })));
    verify("B: every losing payment is invalid_order_state", payRace.filter((r) => r.status === 409)
      .every((r) => r.body?.error?.code === "invalid_order_state"), payRequest,
    payRace.filter((r) => r.status === 409).map((r) => ({ status: r.status, body: r.body })));
    const payWinner = payRace.find((r) => r.status === 200);
    const paidOrder = pendingOrderId ? await t.api("GET", `/api/orders/${pendingOrderId}`, { token: fixture.owner.token }) : null;
    verify("B: one payment issues three tickets", (payWinner?.body?.tickets?.length ?? paidOrder?.body?.tickets?.length) === 3,
      payRequest, payWinner ? { status: payWinner.status, body: payWinner.body } : paidOrder);
    const ledgerAfterPay = await t.api("GET", `/api/orgs/${fixture.orgId}/ledger`, { token: fixture.owner.token });
    const payEntries = ledgerAfterPay.body?.items?.filter((entry: { order_id: string; type: string }) =>
      entry.order_id === pendingOrderId && entry.type === "payment") ?? [];
    verify("B: exactly one payment ledger entry exists for the order", payEntries.length === 1,
      { method: "GET", path: `/api/orgs/${fixture.orgId}/ledger`, headers: { authorization: "Bearer <owner>" }, body: undefined },
      { status: ledgerAfterPay.status, body: { entries: payEntries, summary: ledgerAfterPay.body?.summary } });

    const checkinBuyer = await register(t, "Check-in Race Buyer");
    const checkinOrder = await order(t, checkinBuyer.token, fixture.eventId,
      [{ ticket_type_id: checkinType!.id, quantity: 1 }], "concurrency-c-order");
    const checkinPaid = checkinOrder.status === 201
      ? await pay(t, checkinBuyer.token, checkinOrder.body.order.id)
      : null;
    const ticketCode = checkinPaid?.body?.tickets?.[0]?.code;
    const checkins = ticketCode
      ? await Promise.all(Array.from({ length: 20 }, () => t.api("POST",
        `/api/orgs/${fixture.orgId}/events/${fixture.eventId}/check-in`,
        { token: fixture.owner.token, body: { code: ticketCode } })))
      : [];
    const checkinRequest = {
      method: "POST", path: `/api/orgs/${fixture.orgId}/events/${fixture.eventId}/check-in`,
      headers: { authorization: "Bearer <owner>" }, body: { code: ticketCode ?? "<missing-ticket-code>" },
    };
    verify("C: one check-in ticket is paid and issued", checkinOrder.status === 201 && checkinPaid?.status === 200
      && checkinPaid.body.tickets.length === 1, checkinRequest,
    { order: { status: checkinOrder.status, body: checkinOrder.body }, payment: checkinPaid && { status: checkinPaid.status, body: checkinPaid.body } });
    verify("C: exactly one of 20 concurrent check-ins succeeds", checkins.filter((r) => r.status === 200).length === 1
      && checkins.filter((r) => r.status === 409).length === 19, checkinRequest,
    checkins.map((r) => ({ status: r.status, body: r.body })));
    verify("C: every losing check-in is already_checked_in", checkins.filter((r) => r.status === 409)
      .every((r) => r.body?.error?.code === "already_checked_in"), checkinRequest,
    checkins.filter((r) => r.status === 409).map((r) => ({ status: r.status, body: r.body })));

    const paidOrderTotals = winners.reduce((sum, winner) => sum + winner.total, 0)
      + (pending.status === 201 ? pending.body.order.total_cents : 0)
      + (checkinOrder.status === 201 ? checkinOrder.body.order.total_cents : 0);
    const ledgerBeforeRefund = await t.api("GET", `/api/orgs/${fixture.orgId}/ledger`, { token: fixture.owner.token });
    verify("D: ledger gross equals paid totals, with no refunds", ledgerBeforeRefund.body?.summary?.gross_cents === paidOrderTotals
      && ledgerBeforeRefund.body?.summary?.refunded_cents === 0
      && ledgerBeforeRefund.body?.summary?.net_cents === paidOrderTotals,
    { method: "GET", path: `/api/orgs/${fixture.orgId}/ledger`, headers: { authorization: "Bearer <owner>" }, body: undefined },
    { status: ledgerBeforeRefund.status, body: ledgerBeforeRefund.body });
    const refundTicket = paidOrder?.body?.tickets?.[0];
    const refundResponse = refundTicket && pendingOrderId
      ? await t.api("POST", `/api/orgs/${fixture.orgId}/orders/${pendingOrderId}/refunds`, {
        token: fixture.owner.token, body: { ticket_ids: [refundTicket.id] }, headers: { "idempotency-key": "concurrency-d-refund" },
      })
      : null;
    const ledgerAfterRefund = await t.api("GET", `/api/orgs/${fixture.orgId}/ledger`, { token: fixture.owner.token });
    verify("D: refunding one ticket lowers net by its price", refundResponse?.status === 201
      && ledgerAfterRefund.body?.summary?.gross_cents === paidOrderTotals
      && ledgerAfterRefund.body?.summary?.refunded_cents === 2500
      && ledgerAfterRefund.body?.summary?.net_cents === paidOrderTotals - 2500,
    { method: "POST", path: `/api/orgs/${fixture.orgId}/orders/${pendingOrderId ?? "<missing-order-id>"}/refunds`,
      headers: { authorization: "Bearer <owner>", "Idempotency-Key": "concurrency-d-refund" }, body: { ticket_ids: [refundTicket?.id ?? "<missing-ticket-id>"] } },
    { refund: refundResponse && { status: refundResponse.status, body: refundResponse.body }, ledger: ledgerAfterRefund.body });

    console.log(`CONCURRENCY_RESULTS ${JSON.stringify({ passed: checks - findings.length, total: checks, failures: findings.length })}`);
    expect(findings, JSON.stringify(findings, null, 2)).toEqual([]);
  });
});

describe.skipIf(!reachable)("live Addendum B races", () => {
  let t: TestApp;
  let fixture: Awaited<ReturnType<typeof setupEvent>>;
  let buyers: Awaited<ReturnType<typeof register>>[];
  type Request = { method: string; path: string; opts?: Parameters<TestApp["api"]>[2] };
  type Response = Awaited<ReturnType<TestApp["api"]>>;

  beforeAll(async () => {
    t = makeLiveApp();
    fixture = await setupEvent(t, [{ quantity: 200, max_per_order: 2 }]);
    buyers = await Promise.all(Array.from({ length: 30 }, () => register(t, "Addendum Race Buyer")));
  });

  async function race(name: string, requests: Request[]) {
    const responses = await Promise.all(requests.map(async ({ method, path, opts }) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          t.api(method, path, opts),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`HTTP timeout: ${method} ${path}`)), 15_000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }));
    const evidence = JSON.stringify(requests.map((request, i) => ({
      method: request.method, path: request.path, body: request.opts?.body,
      idempotency_key: request.opts?.headers?.["idempotency-key"],
      response: { status: responses[i]!.status, body: responses[i]!.body },
    })), null, 2);
    console.log(`ADDENDUM_RACE ${JSON.stringify({ name, statuses: statuses(responses), errors: responses.map((r) => r.body?.error?.code ?? null) })}`);
    expect(responses.every((r) => r.status >= 200 && r.status < 500), evidence).toBe(true);
    return { responses, evidence };
  }

  const checkLosers = (responses: Response[], code: string, evidence: string) => {
    expect(responses.filter((r) => r.status !== 201).every((r) =>
      r.status === 409 && r.body?.error?.code === code), evidence).toBe(true);
  };
  const promoPath = () => `/api/orgs/${fixture.orgId}/events/${fixture.eventId}/promo-codes`;
  async function promo(code: string, max_redemptions = 100) {
    expect(await t.api("POST", promoPath(), { token: fixture.owner.token,
      body: { code, discount_type: "amount", discount_value: 100, max_redemptions },
    })).toMatchObject({ status: 201 });
  }
  function promoRequest(buyer: Awaited<ReturnType<typeof register>>, code: string, key: string): Request {
    return { method: "POST", path: `/api/events/${fixture.eventId}/orders`, opts: {
      token: buyer.token, headers: { "idempotency-key": key },
      body: { promo_code: code, items: [{ ticket_type_id: fixture.ticketTypes[0].id, quantity: 1 }] },
    } };
  }
  async function redemptions(code: string) {
    const result = await t.api("GET", promoPath(), { token: fixture.owner.token });
    expect(result.status).toBe(200);
    return result.body.items.find((p: { code: string }) => p.code === code)?.redemptions;
  }

  it("caps 30 simultaneous distinct-buyer promo orders at five redemptions", async () => {
    await promo("RACE-CAP", 5);
    const { responses, evidence } = await race("promo-cap", buyers.map((buyer, i) => promoRequest(buyer, "RACE-CAP", `cap-${i}`)));
    expect(responses.filter((r) => r.status === 201), evidence).toHaveLength(5);
    checkLosers(responses, "promo_code_exhausted", evidence);
    expect(await redemptions("RACE-CAP")).toBe(5);
  });

  it("allows one redemption per user across ten different idempotency keys", async () => {
    await promo("RACE-USER");
    const { responses, evidence } = await race("promo-user", Array.from({ length: 10 }, (_, i) => promoRequest(buyers[0]!, "RACE-USER", `user-${i}`)));
    expect(responses.filter((r) => r.status === 201), evidence).toHaveLength(1);
    checkLosers(responses, "promo_code_already_used", evidence);
    expect(await redemptions("RACE-USER")).toBe(1);
  });

  it("replays twenty identical concurrent promo orders as one order and redemption", async () => {
    await promo("RACE-REPLAY");
    const { responses, evidence } = await race("promo-replay", Array.from({ length: 20 }, () => promoRequest(buyers[0]!, "RACE-REPLAY", "replay-same-key")));
    expect(responses.every((r) => r.status >= 200 && r.status < 300), evidence).toBe(true);
    const ids = responses.map((r) => r.body?.order?.id);
    expect(ids.every((id) => typeof id === "string"), evidence).toBe(true);
    expect(new Set(ids).size, evidence).toBe(1);
    expect(await redemptions("RACE-REPLAY")).toBe(1);
  });

  it("never double-holds overlapping pairs of seats across twenty buyers", async () => {
    const created = await t.api("POST", `/api/orgs/${fixture.orgId}/events/${fixture.eventId}/ticket-types`, {
      token: fixture.owner.token, body: { name: "Race Seats", price_cents: 1000, max_per_order: 2,
        seats: Array.from({ length: 10 }, (_, i) => `A${i + 1}`) },
    });
    expect(created.status).toBe(201);
    const ttId = created.body.ticket_type.id;
    const pairs = Array.from({ length: 20 }, (_, i) => [`A${i % 10 + 1}`, `A${(i + 1) % 10 + 1}`]);
    const { responses, evidence } = await race("seats", pairs.map((seats, i) => ({
      method: "POST", path: `/api/events/${fixture.eventId}/orders`, opts: { token: buyers[i]!.token,
        headers: { "idempotency-key": `seats-${i}` }, body: { items: [{ ticket_type_id: ttId, seats }] } },
    })));
    const winners = responses.flatMap((r, i) => r.status === 201 ? pairs[i]! : []);
    expect(winners.length, evidence).toBeGreaterThan(0);
    expect(new Set(winners).size, evidence).toBe(winners.length);
    checkLosers(responses, "seat_unavailable", evidence);
    const map = await t.api("GET", `/api/events/${fixture.eventId}/ticket-types/${ttId}/seats`);
    expect(map.status).toBe(200);
    expect(map.body.items).toHaveLength(10);
    expect(map.body.items.filter((seat: { status: string }) => seat.status === "held")).toHaveLength(winners.length);
    expect(map.body.items.filter((seat: { status: string }) => seat.status === "held").map((seat: { label: string }) => seat.label).sort()).toEqual([...winners].sort());
  });

  for (const kind of ["check-in", "refund", "transfer"] as const) {
    it(`serializes transfer versus ${kind} over twenty fresh tickets`, async () => {
      let transferWins = 0;
      let otherWins = 0;
      for (let round = 0; round < 20; round++) {
        const buyer = buyers[0]!;
        const recipient = buyers[1]!;
        const bought = await buyTickets(t, buyer.token, fixture.eventId, fixture.ticketTypes[0].id);
        const ticket = bought.tickets[0];
        const transfer: Request = { method: "POST", path: `/api/tickets/${ticket.id}/transfer`,
          opts: { token: buyer.token, body: { to_email: recipient.email } } };
        const other: Request = kind === "check-in"
          ? { method: "POST", path: `/api/orgs/${fixture.orgId}/events/${fixture.eventId}/check-in`,
            opts: { token: fixture.owner.token, body: { code: ticket.code } } }
          : kind === "refund"
            ? { method: "POST", path: `/api/orgs/${fixture.orgId}/orders/${bought.order.id}/refunds`,
              opts: { token: fixture.owner.token, headers: { "idempotency-key": `refund-${round}` }, body: { ticket_ids: [ticket.id] } } }
            : { method: "POST", path: transfer.path,
              opts: { token: buyer.token, body: { to_email: buyers[2]!.email } } };
        // Alternate submission order to exercise both lock acquisition directions.
        const requests = round % 2 === 0 ? [transfer, other] : [other, transfer];
        const { responses, evidence } = await race(`transfer-${kind}-${round}`, requests);
        const moved = responses[round % 2 === 0 ? 0 : 1]!;
        const rival = responses[round % 2 === 0 ? 1 : 0]!;
        if (moved.status === 200) transferWins++; else otherWins++;
        if (kind === "check-in") {
          expect((moved.status === 200 && rival.status === 404 && rival.body?.error?.code === "not_found")
            || (rival.status === 200 && moved.status === 409 && moved.body?.error?.code === "ticket_checked_in"), evidence).toBe(true);
        } else if (kind === "refund") {
          expect(rival.status, evidence).toBe(201);
          expect(moved.status === 200 || (moved.status === 409 && moved.body?.error?.code === "ticket_void"), evidence).toBe(true);
          const holder = moved.status === 200 ? recipient : buyer;
          const final = await t.api("GET", `/api/tickets/${ticket.id}`, { token: holder.token });
          expect(final, evidence).toMatchObject({ status: 200, body: { ticket: { status: "void", holder_email: holder.email } } });
        } else {
          expect(statuses(responses), evidence).toEqual([200, 404]);
          expect(responses.find((r) => r.status === 404)?.body?.error?.code, evidence).toBe("not_found");
        }
      }
      console.log(`ADDENDUM_ROUNDS ${JSON.stringify({ kind, rounds: 20, transferWins, otherWins })}`);
    }, 120_000);
  }
});

// The thinnest p95 margin: many clients ordering one ticket type queue on its row lock.
// Measured like test/perf/load.ts: closed loop, one request in flight per client.
describe.skipIf(!reachable)("hot ticket type under 50 concurrent clients", () => {
  const CLIENTS = 50;
  const P95_BUDGET_MS = 500;
  let t: TestApp;

  beforeAll(() => { t = makeLiveApp(); });

  type Result = { status: number; code?: string; ms: number };
  async function closedLoop(count: number, send: (i: number) => Promise<{ status: number; body: any }>) {
    let next = 0;
    const results: Result[] = [];
    await Promise.all(Array.from({ length: CLIENTS }, async () => {
      for (let i = next++; i < count; i = next++) {
        const start = performance.now();
        const { status, body } = await send(i);
        results.push({ status, code: body?.error?.code, ms: performance.now() - start });
      }
    }));
    return results;
  }
  const p95 = (results: Result[], label = "") => {
    const value = results.map((r) => r.ms).sort((a, b) => a - b)[Math.ceil(results.length * 0.95) - 1]!;
    if (label) console.info(`${label}: p95 ${value.toFixed(1)} ms over ${results.length} requests`);
    return value;
  };

  // One published event whose only ticket type is the hot one. `spec` is a quantity or extra ticket type fields.
  async function hotEvent(spec: number | Record<string, unknown>, opts: { buyers?: number; tax_rate_bps?: number } = {}) {
    const fields = typeof spec === "number" ? { quantity: spec } : spec;
    const fixture = await setupEvent(t, [{ name: "Hot", price_cents: 2500, max_per_order: 10, ...fields } as TicketTypeInput]);
    const { eventId, ticketTypes: [hot] } = fixture;
    if (opts.tax_rate_bps !== undefined) {
      expect(await t.api("PATCH", `/api/orgs/${fixture.orgId}/events/${eventId}`, {
        token: fixture.owner.token, body: { tax_rate_bps: opts.tax_rate_bps } })).toMatchObject({ status: 200 });
    }
    const buyers = await Promise.all(Array.from({ length: opts.buyers ?? CLIENTS }, () => register(t, "Hot Buyer")));
    const post = (i: number, body: Record<string, unknown>) => t.api("POST", `/api/events/${eventId}/orders`, {
      token: buyers[i % buyers.length]!.token, headers: { "idempotency-key": `hot-${eventId}-${i}` }, body });
    const send = (i: number) =>
      order(t, buyers[i % buyers.length]!.token, eventId, [{ ticket_type_id: hot!.id, quantity: 1 }], `hot-${eventId}-${i}`);
    const remaining = async () => (await t.api("GET", `/api/events/${eventId}`)).body.ticket_types[0].remaining as number;
    return { ...fixture, hot: hot!, post, send, remaining };
  }

  // 100 warmup + 1000 measured orders; every one must be 201 and the measured p95 must fit the budget.
  async function hotRun(label: string, send: (i: number) => Promise<{ status: number; body: any }>) {
    const bodies: any[] = [];
    const record = async (i: number) => { const r = await send(i); bodies[i] = r.body; return r; };
    const warmup = await closedLoop(100, record);
    const measured = await closedLoop(1000, (i) => record(i + 100));
    expect(warmup.filter((r) => r.status !== 201)).toEqual([]);
    expect(measured.filter((r) => r.status !== 201)).toEqual([]);
    expect(p95(measured, label)).toBeLessThan(P95_BUDGET_MS);
    return bodies;
  }

  it("keeps order creation p95 under 500 ms with 50 buyers on one ticket type, and holds exactly what it sold", async () => {
    const quantity = 2000;
    const { send, remaining } = await hotEvent(quantity);
    const warmup = await closedLoop(100, send);
    const measured = await closedLoop(1000, (i) => send(i + 100));

    expect(warmup.every((r) => r.status === 201)).toBe(true);
    expect(measured.filter((r) => r.status !== 201)).toEqual([]);
    expect(p95(measured, "hot order create")).toBeLessThan(P95_BUDGET_MS);
    expect(await remaining()).toBe(quantity - 1100);
  }, 120_000);

  it("sells out a hot ticket type under load: exactly the stock wins, the rest get 409 sold_out, p95 under 500 ms", async () => {
    const quantity = 200;
    const { send, remaining } = await hotEvent(quantity);
    const results = await closedLoop(300, send);

    expect(results.filter((r) => r.status === 201)).toHaveLength(quantity);
    expect(results.filter((r) => r.status === 409 && r.code === "sold_out")).toHaveLength(100);
    expect(p95(results, "hot sell-out")).toBeLessThan(P95_BUDGET_MS);
    expect(await remaining()).toBe(0);
  }, 120_000);

  it("keeps public event reads under 500 ms p95 while 50 clients order the same hot ticket type", async () => {
    const { eventId, send } = await hotEvent(5000);
    // Even indexes order, odd indexes read the event the orders are queueing on.
    const results = await closedLoop(1000, (i) => i % 2 === 0 ? send(i) : t.api("GET", `/api/events/${eventId}`));
    expect(results.filter((r) => r.status !== 201 && r.status !== 200)).toEqual([]);
    expect(results.filter((r) => r.status === 201)).toHaveLength(500);
    expect(p95(results.filter((r) => r.status === 200), "event reads during hot orders")).toBeLessThan(P95_BUDGET_MS);
  }, 120_000);

  it("keeps p95 under 500 ms when every order redeems the same promo code on one ticket type", async () => {
    const quantity = 5000;
    const { orgId, eventId, owner, hot, post, remaining } = await hotEvent(quantity, { buyers: 1100 });
    const promoPath = `/api/orgs/${orgId}/events/${eventId}/promo-codes`;
    expect(await t.api("POST", promoPath, { token: owner.token,
      body: { code: "HOT10", discount_type: "percent", discount_value: 10, max_redemptions: null } })).toMatchObject({ status: 201 });
    await hotRun("hot promo order create", (i) =>
      post(i, { promo_code: "HOT10", items: [{ ticket_type_id: hot.id, quantity: 1 }] }));
    expect(await remaining()).toBe(quantity - 1100);
    const promos = await t.api("GET", promoPath, { token: owner.token });
    expect(promos.body.items.find((p: { code: string }) => p.code === "HOT10")?.redemptions).toBe(1100);
  }, 180_000);

  it("keeps p95 under 500 ms when every order holds a distinct seat on one seated ticket type", async () => {
    const { eventId, hot, post } = await hotEvent({ quantity: undefined, seats: Array.from({ length: 1200 }, (_, i) => `S${i + 1}`) });
    await hotRun("hot seated order create", (i) =>
      post(i, { items: [{ ticket_type_id: hot.id, seats: [`S${i + 1}`] }] }));
    let held = 0;
    let cursor: string | null = "";
    while (cursor !== null) {
      const map = await t.api("GET", `/api/events/${eventId}/ticket-types/${hot.id}/seats?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      expect(map.status).toBe(200);
      held += map.body.items.filter((seat: { status: string }) => seat.status === "held").length;
      cursor = map.body.next_cursor ?? null;
    }
    expect(held).toBe(1100);
  }, 120_000);

  it("keeps p95 under 500 ms when every order on one free ticket type is paid and issued at once", async () => {
    const quantity = 2000;
    const { send, remaining } = await hotEvent({ quantity, price_cents: 0, fee_cents: 0 });
    const bodies = await hotRun("hot free order create", send);
    expect(bodies.filter((b) => b?.order?.status !== "paid" || b?.tickets?.length !== 1)).toEqual([]);
    expect(await remaining()).toBe(quantity - 1100);
  }, 120_000);

  it("keeps p95 under 500 ms with a fee and event tax on one ticket type, and totals every order exactly", async () => {
    const { send } = await hotEvent({ quantity: 2000, price_cents: 2500, fee_cents: 300 }, { tax_rate_bps: 1300 });
    const bodies = await hotRun("hot taxed order create", send);
    expect(bodies.filter((b) => b?.order?.total_cents !== 2500 + 300 + 364)).toEqual([]);
  }, 120_000);
});
