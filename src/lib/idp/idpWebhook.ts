import { createHmac, timingSafeEqual } from "node:crypto";

import { eq } from "drizzle-orm";
import { Elysia } from "elysia";
import type { db as appDb } from "../db";
import { users } from "../db/schema";
import { syncWrite } from "../sync/syncWrite";
import { lockIdentity, recordDeletedIdentity } from "./deletedIdentity";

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

/**
 * Delete everything Beacon's API keeps for the Gatekeeper account
 * `identityProviderId`: its user row, and with it (by cascade) its memories,
 * preferences and sync cursors. Taken under the user's sync lock, so a push
 * in flight finishes first, and recorded as a deleted identity in the same
 * transaction, so a sign-in token still valid afterwards cannot create the
 * user again. Deleting an account that is already gone only records it
 */
const deleteAccount = async (
  db: Db,
  identityProviderId: string,
  timeoutMs?: number,
): Promise<boolean> => {
  const [user] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.identityProviderId, identityProviderId));
  if (!user) {
    await db.transaction(async (tx) => {
      await lockIdentity(tx, identityProviderId);
      await recordDeletedIdentity(tx, identityProviderId);
    });
    return false;
  }
  await syncWrite(
    db,
    user.id,
    async (tx) => {
      await lockIdentity(tx, identityProviderId);
      await recordDeletedIdentity(tx, identityProviderId);
      await tx.delete(users).where(eq(users.id, user.id));
    },
    timeoutMs,
  );
  return true;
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
    async ({ request, status }) => {
      if (!secret) return status(503, { error: "Not configured" });
      const body = await request.text();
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
          err instanceof Error ? err.message : err,
        );
        return status(500, { error: "Internal Server Error" });
      }
    },
  );
