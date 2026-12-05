import type { FastifyInstance } from "fastify";
import type { Ctx } from "../context.js";
import { attendeesRoutes } from "./attendees.js";
import { authRoutes } from "./auth.js";
import { cancelRoutes } from "./cancel.js";
import { checkinRoutes } from "./checkin.js";
import { coversRoutes } from "./covers.js";
import { eventsRoutes } from "./events.js";
import { ordersRoutes } from "./orders.js";
import { orgsRoutes } from "./orgs.js";
import { promoRoutes } from "./promo.js";
import { teamsRoutes } from "./teams.js";
import { refundsRoutes } from "./refunds.js";
import { ticketsRoutes } from "./tickets.js";
import { waitlistRoutes } from "./waitlist.js";
import { webhooksRoutes } from "./webhooks.js";

export async function registerRoutes(app: FastifyInstance, ctx: Ctx): Promise<void> {
  for (const register of [authRoutes, orgsRoutes, teamsRoutes, eventsRoutes, ordersRoutes, promoRoutes, ticketsRoutes, refundsRoutes, waitlistRoutes, checkinRoutes, attendeesRoutes, coversRoutes, webhooksRoutes, cancelRoutes]) {
    register(app, ctx);
  }
}
