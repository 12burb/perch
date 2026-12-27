/**
 * better-auth (spec §2, §7.1 /api/auth/*): email + password, passkeys, generic OIDC, with the Drizzle
 * adapter over the auth_* tables. A Perch `users` profile row is created for every auth user
 * (databaseHooks). Passkeys use the instance's public origin as rpID/origin, and `localhost` for a
 * machine's own address, since a passkey belongs to a name and never to a number.
 */
import { passkey } from "@better-auth/passkey";
import { authSchema, type DbHandle } from "@perch/db";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { createAuthMiddleware } from "better-auth/api";
import { genericOAuth } from "better-auth/plugins";
import type { Logger } from "pino";
import { type Env, isLoopback } from "../env.ts";
import { MAIL, mailerFor } from "../mail.ts";
import { ensureProfile } from "../services/users.ts";
import { trustedOrigins } from "./edge.ts";

export type CreateAuthOptions = {
  env: Env;
  db: DbHandle;
  log: Logger;
  /**
   * Told when sessions end by being signed out or revoked, one at a time (ADR-0199). When very many
   * end at once it is told of some of them, and of one at least: see where it is called.
   */
  onSessionEnded?: (id: string) => void;
};

/** How long a browser's cookie answers for its session before the session's row is asked again. */
const COOKIE_CACHE_S = 5 * 60;

/**
 * Which cached cookies still count (ADR-0210). The cookie is written with a version that stands for
 * the last time a session of that person ended, so from then on every older one of theirs is not
 * believed and the row is asked. The start of this process stands for "none yet": what ended
 * before it is not remembered.
 */
export function cookieVersions(now: () => number = Date.now) {
  const started = String(now());
  const ended = new Map<string, number>();
  return {
    of: (authUserId: string) => String(ended.get(authUserId) ?? started),
    sessionEnded(authUserId: string): void {
      // A cookie from before an end this old has run out by itself.
      for (const [id, at] of ended) if (at < now() - COOKIE_CACHE_S * 1000) ended.delete(id);
      // Always another one than before, also for two ends within a millisecond.
      ended.set(authUserId, Math.max(now(), (ended.get(authUserId) ?? Number(started)) + 1));
    },
  };
}

export function createAuth(options: CreateAuthOptions) {
  const { env, db, log } = options;
  const versions = cookieVersions();
  const origin = new URL(env.publicUrl);
  if (isLoopback(env.publicUrl)) origin.hostname = "localhost";
  const mailer = mailerFor(env, log);

  return betterAuth({
    appName: "Perch",
    baseURL: env.publicUrl,
    basePath: "/api/auth",
    secret: env.sessionSecret,
    database: drizzleAdapter(db.db, { provider: "pg", schema: authSchema }),
    trustedOrigins: [...trustedOrigins(env)],
    logger: {
      disabled: env.logLevel === "silent",
      disableColors: true,
      // better-auth's own lines ride the pino logger so they carry the same redaction and format.
      log: (level, message, ...args) => {
        const fields = args.length > 0 ? { better_auth: args } : {};
        log[level](fields, `[better-auth] ${message}`);
      },
    },
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 10,
      // A new password is what somebody does about a lost laptop, so nothing stays signed in.
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: async ({ user, url }) => {
        // The link goes by mail (PERCH_SMTP_URL) and nowhere else: it carries a reset token, so
        // it never reaches a log line (spec §1.6, ADR-0172), whether or not mail is configured.
        const sent = await mailer.send({ to: user.email, ...MAIL.passwordReset(url) });
        log.info({ email: user.email, sent }, "password reset requested");
      },
    },
    session: {
      cookieCache: {
        enabled: true,
        maxAge: COOKIE_CACHE_S,
        version: (_session, user) => versions.of(user.id),
      },
    },
    hooks: {
      // Changing it signs the other sessions out whether or not the caller thought to ask.
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== "/change-password") return;
        return { context: { body: { ...ctx.body, revokeOtherSessions: true } } };
      }),
    },
    ...(env.authRateLimit ? { rateLimit: { enabled: true } } : {}),
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            await ensureProfile(db.db, { authUserId: user.id, email: user.email, name: user.name });
          },
        },
      },
      // Signing out, "sign out everywhere", ending one session from another: better-auth deletes the
      // rows in every case, and calls this for the ones it read first, a hundred at the most. Old
      // sessions stay in the table until then, so the ones somebody is using may not be among them.
      session: {
        delete: {
          after: async (session) => {
            versions.sessionEnded(session.userId);
            options.onSessionEnded?.(session.id);
          },
        },
      },
    },
    plugins: [
      passkey({ rpID: origin.hostname, rpName: "Perch", origin: origin.origin }),
      ...(env.oidc
        ? [
            genericOAuth({
              config: [
                {
                  providerId: "oidc",
                  clientId: env.oidc.clientId,
                  clientSecret: env.oidc.clientSecret,
                  discoveryUrl: `${env.oidc.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`,
                  scopes: ["openid", "profile", "email"],
                  pkce: true,
                },
              ],
            }),
          ]
        : []),
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;
