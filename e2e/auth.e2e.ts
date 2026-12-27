import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import {
  apiBase,
  createWorkspace,
  isMobile,
  openAccountMenu,
  PASSWORD,
  secondBrowser,
  signIn,
  signOut,
  signUp,
  uniqueEmail,
} from "./helpers.ts";

/**
 * Task 0.8 acceptance (spec §11): sign up, sign in with a passkey, invite accepted — in a real
 * browser at 1440 px and 390 px. Passkeys use Chromium's virtual authenticator over CDP.
 */

async function addVirtualAuthenticator(page: Page): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
}

test("sign up, add a passkey, sign out, sign in with the passkey", async ({ page }, info) => {
  const mobile = isMobile(info.project.name);
  await addVirtualAuthenticator(page);
  await signUp(page, "Dawn", uniqueEmail("dawn"));
  await expect(page.getByRole("heading", { name: "Create your first workspace" })).toBeVisible();

  await openAccountMenu(page, mobile);
  await page.getByRole("dialog").getByRole("link", { name: "Security" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Security" })).toBeVisible();
  await page.getByLabel("Passkey name").fill("test authenticator");
  await page.getByRole("button", { name: "Add passkey" }).click();
  await expect(page.getByRole("list", { name: "Passkeys" }).getByRole("listitem")).toHaveCount(1);
  await expect(page.getByRole("list", { name: "Passkeys" })).toContainText("test authenticator");

  await signOut(page, mobile);
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await expect(page.getByTestId("signed-in-as")).toHaveText("Signed in as Dawn");
  await expect(page).toHaveURL(/\/welcome$/);
});

test("the sign-in page says what went wrong, and only blames the password when it is that", async ({
  page,
}) => {
  await page.goto("/sign-in?error=account_not_linked");
  await expect(page.getByRole("alert")).toContainText("connect single sign-on under Settings");
  await page.getByLabel("Email").fill(uniqueEmail("nobody"));
  await page.getByLabel("Password").fill("not the password at all");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByText("That email and password do not match")).toBeVisible();
  // What the api answers a page it does not take for one of Perch's own.
  await page.route("**/api/auth/sign-in/email", (route) =>
    route.fulfill({ status: 403, json: { code: "INVALID_ORIGIN" } }),
  );
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByText("Perch does not take sign-ins at this address")).toBeVisible();
});

test("an api token is shown once and lists without its secret", async ({ page }) => {
  await signUp(page, "Paige", uniqueEmail("paige"));
  await page.goto("/settings/security");
  await page.getByLabel("Token name").fill("laptop");
  await page.getByRole("button", { name: "Create token" }).click();
  const token = await page.getByTestId("created-token").textContent();
  expect(token?.startsWith("pat_")).toBe(true);
  await expect(page.getByRole("list", { name: "API tokens" })).toContainText("laptop");
  await expect(page.getByRole("list", { name: "API tokens" })).not.toContainText(token ?? "pat_");
  const me = await page.request.get(`${apiBase}/api/me`, {
    headers: { authorization: `Bearer ${token}` },
  });
  expect(me.ok()).toBe(true);
  expect(((await me.json()) as { auth_kind: string }).auth_kind).toBe("token");

  // And the page says where an agent outside Perch takes that token (task 3.12).
  await expect(page.getByRole("heading", { name: "Connect an agent" })).toBeVisible();
  await expect(page.getByText("/mcp/perch")).toBeVisible();
});

test("an invite is accepted by the invited email in a second browser", async ({
  page,
  browser,
}) => {
  await signUp(page, "Dawn", uniqueEmail("owner"));
  const workspaceName = `The Nest ${Date.now()}`;
  const slug = await createWorkspace(page, workspaceName);

  // The owner invites from workspace settings; the accept link is shown for sharing by hand.
  await page.goto(`/${slug}/settings`);
  await page.getByLabel("Email").fill(uniqueEmail("julius").replace(/^julius/, "julius"));
  const inviteeEmail = await page.getByLabel("Email").inputValue();
  await page.getByRole("button", { name: "Create invite" }).click();
  const acceptUrl = (await page.getByTestId("invite-link").textContent()) ?? "";
  const acceptPath = new URL(acceptUrl).pathname;

  const inviteePage = await secondBrowser(browser);
  await inviteePage.goto(acceptPath);
  await expect(inviteePage.getByTestId("invite-body")).toContainText(workspaceName);
  await inviteePage.getByRole("link", { name: "Create an account to accept" }).click();
  await inviteePage.getByLabel("Name").fill("Julius");
  await inviteePage.getByLabel("Email").fill(inviteeEmail);
  await inviteePage.getByLabel("Password").fill(PASSWORD);
  await inviteePage.getByRole("button", { name: "Create account" }).click();
  await expect(inviteePage).toHaveURL(new RegExp(`${acceptPath}$`));
  await inviteePage.getByRole("button", { name: "Accept invite" }).click();
  await expect(inviteePage.getByRole("heading", { level: 1, name: "Home" })).toBeVisible();
  const members = inviteePage.getByRole("list", { name: "Members" });
  await expect(members).toContainText("Julius");
  await expect(members).toContainText("Member");
  await expect(members).toContainText("Dawn");
  await inviteePage.context().close();
});

/** The newest mail to somebody, out of the stand-in mail server (scripts/e2e-server.ts). */
async function mailTo(email: string): Promise<string> {
  const path = process.env.E2E_MANIFEST ?? join(tmpdir(), "perch-e2e-manifest.json");
  const { url } = (JSON.parse(readFileSync(path, "utf8")) as { mail: { url: string } }).mail;
  let found: string | undefined;
  await expect
    .poll(async () => {
      const mails = (await (await fetch(url)).json()) as string[];
      found = mails.reverse().find((one) => one.includes(`To: ${email}`));
      return found !== undefined;
    })
    .toBe(true);
  return found ?? "";
}

test("a forgotten password is reset by mail, and every session ends with it", async ({
  page,
  browser,
}, info) => {
  const email = uniqueEmail("robin");
  await signUp(page, "Robin", email);
  const phone = await secondBrowser(browser);
  await phone.goto("/sign-in");
  await phone.getByRole("link", { name: "Forgot your password?" }).click();
  await expect(phone.getByRole("heading", { name: "Forgot your password?" })).toBeVisible();
  await phone.getByLabel("Email").fill(email);
  await phone.getByRole("button", { name: "Send the link" }).click();
  await expect(phone.getByRole("status")).toContainText("a mail with a link is on its way");

  const link = /http:\S+/.exec(await mailTo(email))?.[0] ?? "";
  expect(link).toContain("/api/auth/reset-password/");
  await phone.goto(link);
  await expect(phone).toHaveURL(/\/reset-password\?token=/);
  await phone.getByLabel("New password", { exact: true }).fill("a wholly new password");
  await phone.getByRole("button", { name: "Set the password" }).click();
  await expect(phone.getByRole("status")).toContainText("Your new password is set");
  await phone.getByRole("link", { name: "Sign in" }).click();
  await phone.getByLabel("Email").fill(email);
  await phone.getByLabel("Password").fill(PASSWORD);
  await phone.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(phone.getByRole("alert")).toHaveText("That email and password do not match");
  await phone.getByLabel("Password").fill("a wholly new password");
  await phone.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(phone.getByTestId("signed-in-as")).toHaveText("Signed in as Robin");

  // The browser that was signed in all along is not any more: its next page is the sign-in page.
  await openAccountMenu(page, isMobile(info.project.name));
  await page.getByRole("dialog").getByRole("link", { name: "Security" }).click();
  await expect(page).toHaveURL(/\/sign-in\?redirect=/);

  // The same link a second time says so, and leads to another one.
  await phone.goto(link);
  await expect(phone.getByRole("alert")).toContainText("does not work any more");
  await phone.getByRole("link", { name: "Ask for another link" }).click();
  await expect(phone).toHaveURL(/\/forgot-password$/);

  // A Perch with no mail server promises none, and says who can do something about it.
  const instance = await (await phone.request.get(`${apiBase}/api/instance`)).json();
  await phone.route("**/api/instance", (route) =>
    route.fulfill({ json: { ...instance, mail: false } }),
  );
  await phone.reload();
  await expect(phone.getByText("This Perch cannot send mail")).toContainText("Whoever runs it");
  await expect(phone.getByRole("button", { name: "Send the link" })).toHaveCount(0);
  await phone.context().close();
});

test("the password is changed in the security settings", async ({ page, browser }) => {
  const email = uniqueEmail("wren");
  await signUp(page, "Wren", email);
  const other = await secondBrowser(browser);
  await signIn(other, { email, password: PASSWORD });

  await page.goto("/settings/security");
  const form = page.getByRole("region", { name: "Password" });
  await form.getByLabel("Current password").fill("not the one at all");
  await form.getByLabel("New password").fill("another good password");
  await form.getByRole("button", { name: "Change password" }).click();
  await expect(form.getByRole("alert")).toHaveText("That is not your current password");
  await form.getByLabel("Current password").fill(PASSWORD);
  await form.getByRole("button", { name: "Change password" }).click();
  await expect(form.getByRole("status")).toContainText("Your password is changed");
  await expect(form.getByLabel("New password")).toHaveValue("");

  // Still signed in here, and nowhere else.
  await page.reload();
  await expect(page.getByRole("heading", { level: 1, name: "Security" })).toBeVisible();
  await other.goto("/settings/security");
  await expect(other).toHaveURL(/\/sign-in/);
  await signIn(other, { email, password: "another good password" });
  await other.context().close();
});

test("a Perch that does not answer is not one that signed you out", async ({ page }, info) => {
  const mobile = isMobile(info.project.name);
  await signUp(page, "Finch", uniqueEmail("finch"));
  const restarting = (status: number) =>
    page.route("**/api/**", (route) => route.fulfill({ status, body: "Bad Gateway" }));

  // Inside the app a page is still a page.
  await restarting(502);
  await openAccountMenu(page, mobile);
  await page.getByRole("dialog").getByRole("link", { name: "Security" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Security" })).toBeVisible();

  // A tab that knows nothing yet says that it could not ask, and asks again.
  await page.goto("/settings/security");
  await expect(page.getByRole("alert")).toContainText("This page did not load");
  await expect(page).toHaveURL(/\/settings\/security$/);
  await page.unroute("**/api/**");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Security" })).toBeVisible();

  // Nor does the sign-in form blame the password.
  await signOut(page, mobile);
  await page.getByLabel("Email").fill("finch@example.test");
  await page.getByLabel("Password").fill(PASSWORD);
  const submit = page.getByRole("button", { name: "Sign in", exact: true });
  await restarting(429);
  await submit.click();
  await expect(page.getByRole("alert")).toContainText("Wait a minute");
  await page.unroute("**/api/**");
  await page.route("**/api/**", (route) => route.abort());
  await submit.click();
  await expect(page.getByRole("alert")).toContainText("Perch did not answer");
  await expect(submit).toBeEnabled();
});
