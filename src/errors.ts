export type ErrorCode =
  | "validation_error"
  | "invalid_local_time"
  | "invalid_card"
  | "max_per_order_exceeded"
  | "unsupported_media_type"
  | "unauthenticated"
  | "payment_declined"
  | "forbidden"
  | "not_found"
  | "email_taken"
  | "slug_taken"
  | "already_member"
  | "last_owner"
  | "team_too_deep"
  | "team_cycle"
  | "team_not_empty"
  | "no_ticket_types"
  | "event_cancelled"
  | "quantity_below_sold"
  | "sold_out"
  | "sales_closed"
  | "idempotency_conflict"
  | "invalid_order_state"
  | "already_refunded"
  | "ticket_checked_in"
  | "not_sold_out"
  | "already_on_waitlist"
  | "already_checked_in"
  | "ticket_void"
  | "payload_too_large"
  | "rate_limited"
  | "invalid_promo_code"
  | "promo_code_taken"
  | "promo_code_exhausted"
  | "promo_code_already_used"
  | "max_redemptions_below_used"
  | "seat_unavailable"
  | "transfer_closed"
  | "transfer_limit_reached"
  | "internal_error";

const STATUS: Record<ErrorCode, number> = {
  validation_error: 400,
  invalid_local_time: 400,
  invalid_card: 400,
  max_per_order_exceeded: 400,
  unsupported_media_type: 400,
  unauthenticated: 401,
  payment_declined: 402,
  forbidden: 403,
  not_found: 404,
  email_taken: 409,
  slug_taken: 409,
  already_member: 409,
  last_owner: 409,
  team_too_deep: 400,
  team_cycle: 400,
  team_not_empty: 409,
  no_ticket_types: 409,
  event_cancelled: 409,
  quantity_below_sold: 409,
  sold_out: 409,
  sales_closed: 409,
  idempotency_conflict: 409,
  invalid_order_state: 409,
  already_refunded: 409,
  ticket_checked_in: 409,
  not_sold_out: 409,
  already_on_waitlist: 409,
  already_checked_in: 409,
  ticket_void: 409,
  payload_too_large: 413,
  rate_limited: 429,
  invalid_promo_code: 400,
  promo_code_taken: 409,
  promo_code_exhausted: 409,
  promo_code_already_used: 409,
  max_redemptions_below_used: 409,
  seat_unavailable: 409,
  transfer_closed: 409,
  transfer_limit_reached: 409,
  internal_error: 500,
};

export class ApiError extends Error {
  readonly status: number;
  constructor(
    readonly code: ErrorCode,
    message?: string,
  ) {
    super(message ?? code.replaceAll("_", " "));
    this.status = STATUS[code];
  }
}

export const notFound = (what = "Resource") => new ApiError("not_found", `${what} not found`);
export const forbidden = () => new ApiError("forbidden", "You are not allowed to perform this action");
export const invalid = (message: string) => new ApiError("validation_error", message);

export function errorBody(code: ErrorCode, message: string) {
  return { error: { code, message } };
}
