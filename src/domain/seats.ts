import type { Client } from "../db/pool.js";
import { invalid } from "../errors.js";

// Call after locking ticket types. Validate every label before reporting availability.
// Expired holds are free immediately, even before the sweeper updates the old order.
export async function lockAndValidateSeats(c: Client, lines: { ticket_type_id: string; seats?: string[] }[]): Promise<boolean> {
  let available = true;
  for (const line of lines) {
    if (!line.seats) continue;
    const labels = line.seats.map((seat) => seat.toLowerCase());
    const found = await c.query<{ status: string; expired: boolean }>(
      `SELECT s.status,
              COALESCE(o.status = 'pending' AND o.expires_at <= clock_timestamp(), false) AS expired
         FROM seats s LEFT JOIN orders o ON o.id = s.order_id
        WHERE s.ticket_type_id = $1 AND s.label_lower = ANY($2) ORDER BY s.seq FOR UPDATE OF s`,
      [line.ticket_type_id, labels],
    );
    if (found.rows.length !== labels.length) throw invalid("Unknown seat");
    if (found.rows.some((s) => s.status !== "available" && !(s.status === "held" && s.expired))) {
      available = false;
    }
  }
  return available;
}

// Call only after locking the available seats for these lines.
export async function holdSeats(c: Client, orderId: string, lines: { ticket_type_id: string; seats?: string[] }[]): Promise<void> {
  for (const line of lines) {
    if (!line.seats) continue;
    await c.query(
      "UPDATE seats SET status = 'held', order_id = $3, ticket_id = NULL WHERE ticket_type_id = $1 AND label_lower = ANY($2)",
      [line.ticket_type_id, line.seats.map((s) => s.toLowerCase()), orderId],
    );
  }
}

export async function releaseOrderSeats(c: Client, orderId: string): Promise<void> {
  await c.query(
    "UPDATE seats SET status = 'available', order_id = NULL, ticket_id = NULL WHERE order_id = $1 AND status = 'held'",
    [orderId],
  );
}
