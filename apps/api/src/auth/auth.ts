/**
 * better-auth (spec §2, §7.1 /api/auth/*): email + password, passkeys, generic OIDC, with the Drizzle
 * adapter over the auth_* tables. A Perch `users` profile row is created for every auth user
 * (databaseHooks). Passkeys use the instance's public origin as rpID/origin.
 */
import { passkey } from "@better-auth/passkey";
import { authSchema, type DbHandle } from "@perch/db";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { genericOAuth } from "better-auth/plugins";
import type { Logger } from "pino";
import type { Env } from "../env.ts";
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

function viewOf(request: Request) {
  return { header: (name: string) => request.headers.get(name) ?? undefined, url: request.url };
}

export function createAuth(options: CreateAuthOptions) {
  const { env, db, log } = options;
  const origin = new URL(env.publicUrl);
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
    onAPIError: { throw: true },
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 10,
      sendResetPassword: async ({ user, url }) => {
        // The link goes by mail (PERCH_SMTP_URL) and nowhere else: it carries a reset token, so
        // it never reaches a log line (spec §1.6, ADR-0172), whether or not mail is configured.
        const sent = await mailer.send({ to: user.email, ...MAIL.passwordReset(url) });
        log.info({ email: user.email, sent }, "password reset requested");
      },
    },
    session: {
      cookieCache: { enabled: true, maxAge: 5 * 60 },
    },
    account: {
      accountLinking: {
        // Signing in through the provider joins an account that is there already when the provider
        // says the address is verified and this instance takes its word for it. The provider is no
        // `trustedProviders` entry: that would join on an address it does not vouch for.
        requireLocalEmailVerified: !env.oidc?.linkByEmail,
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
          after: async (session) => options.onSessionEnded?.(session.id),
        },
      },
    },
    plugins: [
      passkey({ rpID: origin.hostname, rpName: "Perch", origin: env.publicUrl }),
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
