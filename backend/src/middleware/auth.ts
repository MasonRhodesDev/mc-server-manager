import Elysia, { t } from "elysia";
import { jwt } from "@elysiajs/jwt";
import { db } from "../db/index.js";
import type { UserRow } from "../types/index.js";

const JWT_SECRET = process.env.JWT_SECRET ?? "change-me-in-production";

export const jwtPlugin = jwt({
  name: "jwt",
  secret: JWT_SECRET,
  exp: "7d",
});

export type Role = UserRow["role"];

export type JWTPayload = {
  userId: string;
  role: Role;
};

const ROLE_RANK: Record<Role, number> = { viewer: 0, operator: 1, admin: 2 };

export const requireAuth = new Elysia({ name: "require-auth" })
  .use(jwtPlugin)
  .derive({ as: "scoped" }, async ({ jwt, headers, set }) => {
    const auth = headers.authorization;
    const token = auth?.startsWith("Bearer ") ? auth.slice(7) : null;
    if (!token) {
      set.status = 401;
      throw new Error("Unauthorized");
    }

    const payload = await jwt.verify(token) as JWTPayload | false;
    if (!payload) {
      set.status = 401;
      throw new Error("Invalid or expired token");
    }

    const user = await db
      .selectFrom("users")
      .selectAll()
      .where("id", "=", payload.userId)
      .executeTakeFirst();

    if (!user) {
      set.status = 401;
      throw new Error("User not found");
    }

    return { currentUser: user };
  });

export const requireRole = (minimum: Role) =>
  ({ currentUser, set }: { currentUser: UserRow; set: { status?: number | string } }) => {
    const allowed = ROLE_RANK[currentUser.role] >= ROLE_RANK[minimum];
    if (!allowed) {
      set.status = 403;
      throw new Error(`Forbidden: ${minimum} role required`);
    }
  };

export const requireAuthSSE = new Elysia({ name: "require-auth-sse" })
  .use(jwtPlugin)
  .derive({ as: "scoped" }, async ({ jwt, query, set }) => {
    const token = (query as Record<string, string | undefined>).token;
    if (!token) {
      set.status = 401;
      throw new Error("Unauthorized");
    }

    const payload = await jwt.verify(token) as JWTPayload | false;
    if (!payload) {
      set.status = 401;
      throw new Error("Invalid or expired token");
    }

    const user = await db
      .selectFrom("users")
      .selectAll()
      .where("id", "=", payload.userId)
      .executeTakeFirst();

    if (!user) {
      set.status = 401;
      throw new Error("User not found");
    }

    return { currentUser: user };
  });
