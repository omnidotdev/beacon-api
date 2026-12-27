// Environment configuration
// NB: destructured access prevents Bun's bundler from inlining values at build time
const {
  NODE_ENV,
  PORT,
  DATABASE_URL,
  AUTH_BASE_URL,
  AUTH_AUDIENCE,
  AUTH_SECRET,
  GATEWAY_URL,
  GATEWAY_SECRET,
  VORTEX_API_URL,
  VORTEX_API_KEY,
  IDP_WEBHOOK_SECRET,
} = process.env;

export const env = {
  // Server
  port: Number(PORT) || 4000,
  nodeEnv: NODE_ENV || "development",

  // Database
  databaseUrl: DATABASE_URL ?? "",

  // Auth
  authBaseUrl: AUTH_BASE_URL || "https://identity.omni.dev",
  // Audience Gatekeeper mints into Beacon's access tokens (the beacon-app
  // OAuth client's RFC 8707 resource)
  authAudience: AUTH_AUDIENCE || "https://gateway.beacon.omni.dev",
  authSecret: AUTH_SECRET ?? "",

  // Gateway
  gatewayUrl: GATEWAY_URL || "http://localhost:18790",
  gatewaySecret: GATEWAY_SECRET ?? "",

  // Vortex (event streaming)
  vortexApiUrl: VORTEX_API_URL,
  vortexApiKey: VORTEX_API_KEY,

  // Signs Gatekeeper's account deletions, delivered by Vortex to
  // POST /webhooks/idp
  idpWebhookSecret: IDP_WEBHOOK_SECRET,
} as const;

export function validateEnv() {
  const required = ["DATABASE_URL", "AUTH_SECRET", "GATEWAY_SECRET"];
  const missing = required.filter((key) => !process.env[key]);

  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variables: ${missing.join(", ")}`,
    );
  }
}
