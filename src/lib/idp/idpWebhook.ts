import { createHmac, timingSafeEqual } from "node:crypto";

import { Elysia } from "elysia";
import type { db as appDb } from "../db";
import describeError from "../logging/describeError";
import { deleteAccount } from "./deletedIdentity";

type Db = typeof appDb;

/** Ids Gatekeeper issues; anything else is refused before touching data */
const USER_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Whether `signature` is the hex HMAC-SHA256 of `body` under `secret` */
const verifySignature = (
  body: string,
  signature: string,
  secret: string,
): boolean => {
  const expected = createHmac("sha256", secret).update(body).digest();
  const given = Buffer.from(signature, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
};

interface IdpWebhookDeps {
  db: Db;
  /** The secret Vortex signs deliveries with; unset refuses every delivery */
  secret: string | undefined;
  /** The deletion's time limit, as a sync write's (defaults to `syncWrite`'s) */
  timeoutMs?: number;
}

/**
 * `POST /webhooks/idp`: Gatekeeper identity events, delivered by Vortex in
 * the flat shape `{ "eventType": ..., "userId": ... }` and signed in
 * `x-idp-signature` (hex HMAC-SHA256 of the raw body).
 *
 * `user.deleted` deletes the account's data (see `deleteAccount`); other
 * events are acknowledged and ignored. Unsigned or wrongly signed deliveries
 * are a 401, an unset secret a 503 (never processed unverified), and a
 * failed deletion a 500 so Vortex retries it
 */
export const createIdpWebhook = ({ db, secret, timeoutMs }: IdpWebhookDeps) =>
  new Elysia({ name: "idp-webhook" }).post(
    "/webhooks/idp",
    async ({ body: rawBody, request, status }) => {
      if (!secret) return status(503, { error: "Not configured" });
      // The signature covers the raw bytes, so take the body as text: the
      // global rate limiter's hook makes Elysia parse a JSON body before this
      // runs, after which `request.text()` fails with "Body already used"
      const body = typeof rawBody === "string" ? rawBody : "";
      const signature = request.headers.get("x-idp-signature");
      if (!signature || !verifySignature(body, signature, secret)) {
        return status(401, { error: "Invalid signature" });
      }

      let event: { eventType?: unknown; userId?: unknown };
      try {
        event = JSON.parse(body);
      } catch {
        return status(400, { error: "Invalid body" });
      }
      if (event.eventType !== "user.deleted") return { received: true };
      const { userId } = event;
      if (typeof userId !== "string" || !USER_ID.test(userId)) {
        return status(400, { error: "Invalid userId" });
      }

      try {
        const deleted = await deleteAccount(db, userId, timeoutMs);
        console.log(
          deleted
            ? `[IDP Webhook] user.deleted for ${userId}: deleted the account's data`
            : `[IDP Webhook] user.deleted for ${userId}: no data kept`,
        );
        return { received: true };
      } catch (err) {
        console.error(
          `[IDP Webhook] user.deleted for ${userId} failed, Vortex will retry`,
          describeError(err),
        );
        return status(500, { error: "Internal Server Error" });
      }
    },
    { parse: "text" },
  );
