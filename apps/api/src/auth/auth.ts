/**
 * better-auth (spec §2, §7.1 /api/auth/*): email + password, passkeys, generic OIDC, with the Drizzle
 * adapter over the auth_* tables. A Perch `users` profile row is created for every auth user
 * (databaseHooks). Passkeys use the instance's public origin as rpID/origin, and `localhost` for a
 * machine's own address, since a passkey belongs to a name and never to a number.
 */
import { passkey } from "@better-auth/passkey";
import { authSchema, type DbHandle } from "@perch/db";
import { betterAuth, getAuthStateVerificationIdentifier } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { createAuthMiddleware } from "better-auth/api";
import { genericOAuth } from "better-auth/plugins";
import { eq } from "drizzle-orm";
import type { Logger } from "pino";
import { type Env, isLoopback } from "../env.ts";
import { MAIL, mailerFor } from "../mail.ts";
import { ensureProfile } from "../services/users.ts";
import { ownOriginOf, trustedOrigins } from "./edge.ts";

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

function viewOf(request: Request) {
  return { header: (name: string) => request.headers.get(name) ?? undefined, url: request.url };
}

const PROVIDER = "oidc";

/**
 * Whether somebody comes back from the provider to connect it to the account they are signed in to,
 * rather than to sign in: better-auth keeps what a round trip was begun for under its `state`.
 */
async function comesToConnect(db: DbHandle, request: Request): Promise<boolean> {
  const { pathname, searchParams } = new URL(request.url);
  const state = searchParams.get("state");
  if (!state || !pathname.endsWith(`/callback/${PROVIDER}`)) return false;
  const { verification } = authSchema;
  const [begun] = await db.db
    .select({ value: verification.value })
    .from(verification)
    .where(eq(verification.identifier, getAuthStateVerificationIdentifier(state)))
    .limit(1);
  return begun !== undefined && Boolean((JSON.parse(begun.value) as { link?: unknown }).link);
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
    // The same answer the edge gives for writes and sockets: a name Perch is reached by can be
    // signed in to. (Without a request, better-auth asks for the ones that never change.)
    trustedOrigins: (request) => {
      const own = request && ownOriginOf(viewOf(request), env);
      return own ? [...trustedOrigins(env), own] : [...trustedOrigins(env)];
    },
    logger: {
      disabled: env.logLevel === "silent",
      disableColors: true,
      // better-auth's own lines ride the pino logger so they carry the same redaction and format.
      log: (level, message, ...args) => {
        const fields = args.length > 0 ? { better_auth: args } : {};
        log[level](fields, `[better-auth] ${message}`);
      },
    },
    // On in the tests too, which better-auth would otherwise leave it out of.
    advanced: { disableOriginCheck: false },
    // What it did not expect is thrown on to Perch's own error handler, which logs it like any other;
    // left to itself its router prints the error as it came, beside the log and its redaction.
    // A way back from the provider that nobody remembers the start of ends on the sign-in page.
    onAPIError: { throw: true, errorURL: "/sign-in" },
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
    account: {
      accountLinking: {
        // Signing in through the provider joins an account that is there already when the provider
        // says the address is verified and this instance takes its word for it.
        requireLocalEmailVerified: !env.oidc?.linkByEmail,
        // Trusted, a provider's address counts though it does not vouch for it, and many never do.
        // That is for whoever connects the two from inside the account, and never for a sign-in.
        trustedProviders: async (request) =>
          env.oidc && request && (await comesToConnect(db, request)) ? [PROVIDER] : [],
      },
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
                  providerId: PROVIDER,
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
