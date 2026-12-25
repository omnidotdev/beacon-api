/**
 * The identity webhook mounted the way the server mounts it, behind the
 * global rate limiter, whose hook makes Elysia parse the body before the
 * route runs
 */

import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { Elysia } from "elysia";
import { globalRateLimit } from "../rateLimit/clientKey";
import { createIdpWebhook } from "./idpWebhook";

const SECRET = "test-secret";

const app = () =>
  new Elysia()
    .use(globalRateLimit())
    .use(createIdpWebhook({ db: {} as never, secret: SECRET }));

const deliver = (
  body: string,
  signature?: string,
  contentType: string | null = "application/json",
) =>
  app().handle(
    new Request("http://localhost/webhooks/idp", {
      method: "POST",
      headers: {
        ...(contentType ? { "content-type": contentType } : {}),
        ...(signature ? { "x-idp-signature": signature } : {}),
      },
      body,
    }),
  );

const sign = (body: string) =>
  createHmac("sha256", SECRET).update(body).digest("hex");

describe("identity webhook behind the rate limiter", () => {
  test("refuses an unsigned JSON delivery", async () => {
    const response = await deliver("{}");
    expect(response.status).toBe(401);
  });

  test("verifies the signature over the exact bytes sent", async () => {
    const body = '{"eventType":"user.updated",  "userId":"x"}';
    const response = await deliver(body, sign(body));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ received: true });
  });

  test("verifies a delivery with no content type", async () => {
    const body = '{"eventType":"user.updated"}';
    const response = await deliver(body, sign(body), null);
    expect(response.status).toBe(200);
  });

  test("refuses a signature over different bytes", async () => {
    const body = '{"eventType":"user.updated"}';
    const response = await deliver(body, sign(`${body} `));
    expect(response.status).toBe(401);
  });
});
