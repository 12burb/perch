import { expect, test } from "@playwright/experimental-ct-react";
import { expectNoA11yViolations } from "../../playwright/axe.ts";
import { ShellDemo, ShellTypingDemo } from "./shell.demo.tsx";

test.describe("Shell", () => {
  test("renders the five regions as landmarks and toggles them with the keyboard", async ({
    mount,
    page,
  }, info) => {
    const mobile = info.project.name === "mobile";
    await mount(<ShellDemo />);
    if (mobile) {
      // Phone: main only, the tab bar below, the sidebar as a sheet.
      await expect(page.getByRole("main")).toBeVisible();
      await expect(page.getByRole("navigation", { name: "Sections" })).toBeVisible();
      await expect(page.getByRole("navigation", { name: "Modes" })).toHaveCount(0);
      await page.getByRole("button", { name: "Toggle sidebar" }).click();
      await expect(page.getByRole("dialog", { name: "Channels" })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog", { name: "Channels" })).toHaveCount(0);
      return;
    }
    await expect(page.getByRole("navigation", { name: "Modes" })).toBeVisible();
    await expect(page.getByRole("complementary", { name: "Channels" })).toBeVisible();
    await expect(page.getByRole("main")).toBeVisible();
    await expect(page.getByRole("complementary", { name: "Thread" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Drawer" })).toBeVisible();

    await page.keyboard.press("ControlOrMeta+b");
    await expect(page.getByRole("complementary", { name: "Channels" })).toHaveCount(0);
    await page.keyboard.press("ControlOrMeta+.");
    await expect(page.getByRole("complementary", { name: "Thread" })).toHaveCount(0);
    await page.keyboard.press("ControlOrMeta+j");
    await expect(page.getByRole("region", { name: "Drawer" })).toHaveCount(0);
    await page.getByRole("button", { name: "Toggle panel" }).click();
    await expect(page.getByRole("complementary", { name: "Thread" })).toBeVisible();
    await page.getByRole("button", { name: "Close panel" }).click();
    await expect(page.getByRole("complementary", { name: "Thread" })).toHaveCount(0);
  });

  test("rail tabs, sidebar sections, and drawer tabs are keyboard complete", async ({
    mount,
    page,
  }, info) => {
    test.skip(info.project.name === "mobile", "desktop regions only");
    await mount(<ShellDemo />);
    const tabs = page.getByRole("tablist", { name: "Modes" });
    await expect(tabs.getByRole("tab", { name: "Home" })).toHaveAttribute("aria-selected", "true");
    await tabs.getByRole("tab", { name: "Home" }).focus();
    await page.keyboard.press("ArrowDown");
    await expect(tabs.getByRole("tab", { name: "Code" })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByText("Mode: code")).toBeVisible();
    await expect(tabs.getByRole("tab", { name: "Inbox" })).toContainText("3");

    const section = page.getByRole("button", { name: /^Channels/ });
    await expect(section).toHaveAttribute("aria-expanded", "true");
    await section.click();
    await expect(section).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByRole("button", { name: "general" })).toBeHidden();
    await expect(section).toContainText("2");
    await section.click();
    await expect(page.getByRole("button", { name: "general" })).toBeVisible();
    await expect(page.getByRole("button", { name: "general" })).toHaveAttribute(
      "aria-current",
      "page",
    );

    const drawerTabs = page.getByRole("tablist", { name: "Drawer" });
    await drawerTabs.getByRole("tab", { name: "Terminal" }).focus();
    await page.keyboard.press("ArrowRight");
    await expect(drawerTabs.getByRole("tab", { name: "Console" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(page.getByRole("tabpanel")).toContainText("console");
  });

  for (const theme of ["dark", "light"] as const) {
    test(`passes axe in the ${theme} theme`, async ({ mount, page }) => {
      await mount(<ShellDemo />, { hooksConfig: { theme } });
      await expectNoA11yViolations(page);
    });
  }

  test("turning a phone on its side keeps what is typed in every region", async ({
    mount,
    page,
  }, info) => {
    test.skip(info.project.name === "mobile", "it sets both widths itself");
    await mount(<ShellTypingDemo />);
    const upright = () => page.setViewportSize({ width: 390, height: 844 });
    const onItsSide = () => page.setViewportSize({ width: 844, height: 390 });
    const [main, panel, drawer] = ["page", "panel", "drawer"].map((where) =>
      page.getByLabel(`In the ${where}`, { exact: true }),
    );
    if (!main || !panel || !drawer) throw new Error("three places to type");
    await onItsSide();
    await main.fill("a page");
    await drawer.fill("a drawer");
    await panel.fill("a pan");
    // Whoever is typing in the panel goes on typing in it, in the sheet it is on a phone.
    await upright();
    await expect(page.getByRole("dialog", { name: "Item" })).toBeVisible();
    await expect(panel).toBeFocused();
    await page.keyboard.type("el");
    // Using the sheet is not leaving it.
    await page.getByRole("button", { name: "In the panel too" }).click();
    await expect(panel).toHaveValue("a panel");
    await expectNoA11yViolations(page);
    // Tab goes round in the sheet, from the last thing in it to the first and back.
    const close = page.getByRole("dialog", { name: "Item" }).getByRole("button", { name: "Close" });
    await page.keyboard.press("Tab");
    await expect(close).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(page.getByRole("button", { name: "In the panel too" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Item" })).toHaveCount(0);
    await expect(main).toHaveValue("a page");
    await expect(drawer).toHaveValue("a drawer");

    // And what is out of sight at the new width is still there when it comes back.
    await onItsSide();
    await panel.fill("once more");
    await main.focus();
    await upright();
    await expect(panel).toBeHidden();
    await expect(main).toBeFocused();
    await onItsSide();
    await expect(panel).toHaveValue("once more");
  });
});
