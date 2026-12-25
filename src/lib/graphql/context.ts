import { eq } from "drizzle-orm";
import { createWithPgClient } from "postgraphile/adaptors/pg";
import { extractBearerToken, verifyToken } from "../auth/jwt";
import { db, pgPool, users } from "../db";
import {
  deleteAccount,
  isDeletedIdentity,
  lockIdentity,
} from "../idp/deletedIdentity";

export interface Observer {
  id: string;
  email: string | null;
  name: string | null;
  avatarUrl: string | null;
  identityProviderId: string;
}

interface GraphQLContext {
  observer: Observer | null;
  /** Drizzle client, read by custom Grafast plans via `context().get("db")`. */
  db: typeof db;
  /** Postgres client factory required by Postgraphile's pg plans. */
  withPgClient: ReturnType<typeof createWithPgClient>;
}

// Grafast context augmentation (read within plan resolvers).
// See https://grafast.org/grafast/step-library/standard-steps/context
declare global {
  namespace Grafast {
    interface Context {
      observer: Observer | null;
      db: typeof db;
    }
  }
}

const withPgClient = createWithPgClient({ pool: pgPool });

/**
 * The user for Gatekeeper account `sub`, created on its first sign-in, or
 * `undefined` when the account was deleted: a token still valid after the
 * deletion must not bring it back. Created under the account's lock, so a
 * deletion cannot land between the check and the insert. A user found for
 * an account recorded as deleted is a leftover the deletion missed: it is
 * deleted now, and the account refused.
 *
 * `beforeInsert` runs once the account is locked and known not deleted,
 * just before its user is created; tests pause there
 */
export const findOrCreateUser = async (
  database: typeof db,
  payload: { sub: string; email?: string; name?: string; picture?: string },
  { beforeInsert }: { beforeInsert?: () => Promise<void> } = {},
) => {
  const [found] = await database
    .select()
    .from(users)
    .where(eq(users.identityProviderId, payload.sub));
  if (found) {
    if (!(await isDeletedIdentity(database, payload.sub))) return found;
    await deleteAccount(database, payload.sub);
    return undefined;
  }
  return database.transaction(async (tx) => {
    await lockIdentity(tx, payload.sub);
    if (await isDeletedIdentity(tx, payload.sub)) return undefined;
    await beforeInsert?.();
    const [created] = await tx
      .insert(users)
      .values({
        identityProviderId: payload.sub,
        email: payload.email,
        name: payload.name,
        avatarUrl: payload.picture,
      })
      .onConflictDoNothing()
      .returning();
    if (created) return created;
    const [existing] = await tx
      .select()
      .from(users)
      .where(eq(users.identityProviderId, payload.sub));
    return existing;
  });
};

/**
 * The GraphQL context for `request`. `verify` and `database` default to the
 * app's; tests pass their own
 */
export async function createContext(
  request: Request,
  {
    verify = verifyToken,
    database = db,
  }: { verify?: typeof verifyToken; database?: typeof db } = {},
): Promise<GraphQLContext> {
  const authHeader = request.headers.get("authorization");
  const token = extractBearerToken(authHeader);

  if (!token) {
    return { observer: null, db, withPgClient };
  }

  const payload = await verify(token);
  if (!payload) {
    return { observer: null, db, withPgClient };
  }

  // A deleted account is signed out, whatever its token says
  const user = await findOrCreateUser(database, payload);
  if (!user) {
    return { observer: null, db, withPgClient };
  }

  return {
    observer: {
      id: user.id,
      email: user.email,
      name: user.name,
      avatarUrl: user.avatarUrl ?? null,
      identityProviderId: payload.sub,
    },
    db,
    withPgClient,
  };
}
