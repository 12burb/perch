/**
 * The one shell (spec §4): rail | sidebar | main | panel, with a drawer under main. Rail + sidebar + main
 * by default; panel and drawer on demand. Below the `md` breakpoint only main renders, the rail becomes
 * the mobile tab bar, the sidebar a sheet, and the panel pushes over main. Landmarks per region.
 */
import { PanelBottom, PanelLeft, PanelRight } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { Sheet } from "../components/overlays.tsx";
import { IconButton } from "../components/primitives.tsx";
import { t } from "../i18n/index.ts";
import { cn } from "../utils.ts";
import { useRegion } from "./region.tsx";

export type ShellState = {
  sidebarOpen: boolean;
  panelOpen: boolean;
  drawerOpen: boolean;
  /** On a phone the sidebar and panel are transient sheets, independent of the desktop flags. */
  mobileSheet?: "sidebar" | "panel" | null;
};

export type ShellProps = {
  rail: ReactNode;
  sidebar?: ReactNode;
  sidebarTitle?: string;
  main: ReactNode;
  panel?: ReactNode;
  panelTitle?: string;
  drawer?: ReactNode;
  /** The mobile tab bar rendered below `md`; usually <MobileTabBar/>. */
  mobileTabBar?: ReactNode;
  state: ShellState;
  onStateChange: (state: ShellState) => void;
  className?: string;
};

export const MOBILE_QUERY = "(max-width: 767px)";

export function useIsMobile(): boolean {
  const [mobile, setMobile] = useState(() =>
    typeof window === "undefined" ? false : window.matchMedia(MOBILE_QUERY).matches,
  );
  useEffect(() => {
    const query = window.matchMedia(MOBILE_QUERY);
    const update = () => setMobile(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return mobile;
}

/**
 * One tree at both widths. `main` and the drawer are the same elements in the same place, so turning a
 * phone on its side, or drawing a window narrower, changes how they look and nothing that is in them;
 * the sidebar and the panel move, with theirs (`useRegion`).
 */
export function Shell(props: ShellProps) {
  const mobile = useIsMobile();
  const { state, onStateChange } = props;
  const set = (patch: Partial<ShellState>) => onStateChange({ ...state, ...patch });
  const sidebar = useRegion(props.sidebar, mobile);
  const panel = useRegion(props.panel, mobile);
  const sidebarTitle = props.sidebarTitle ?? t("ui.sidebar");
  const panelTitle = props.panelTitle ?? t("ui.panel");

  // What somebody is in stays open across the width: a sheet as the region beside the page, and the
  // region they were typing in as a sheet.
  // biome-ignore lint/correctness/useExhaustiveDependencies: about the width alone, when it is crossed
  useEffect(() => {
    const sheet = state.mobileSheet;
    if (!mobile && sheet) {
      set({ mobileSheet: null, [sheet === "panel" ? "panelOpen" : "sidebarOpen"]: true });
    } else if (mobile && (panel.inUse || sidebar.inUse)) {
      set({ mobileSheet: panel.inUse ? "panel" : "sidebar" });
    }
  }, [mobile]);

  return (
    <div className={cn("flex h-dvh bg-base text-fg", mobile && "flex-col", props.className)}>
      {mobile ? null : (
        <nav
          aria-label={t("ui.rail")}
          className="flex w-rail shrink-0 flex-col border-r border-border bg-surface"
        >
          {props.rail}
        </nav>
      )}
      {!mobile && props.sidebar && state.sidebarOpen ? (
        <aside
          aria-label={sidebarTitle}
          className="flex w-sidebar shrink-0 flex-col overflow-auto border-r border-border bg-surface"
        >
          {sidebar.place}
        </aside>
      ) : null}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex min-h-0 flex-1">
          <main
            id="main"
            className={cn("relative min-w-0 flex-1 overflow-auto", !mobile && "flex flex-col")}
          >
            {props.main}
          </main>
          {!mobile && props.panel && state.panelOpen ? (
            <aside
              aria-label={panelTitle}
              className="flex w-panel shrink-0 flex-col overflow-auto border-l border-border bg-surface"
            >
              {panel.place}
            </aside>
          ) : null}
        </div>
        {props.drawer && state.drawerOpen ? (
          <section
            aria-label={t("ui.drawer")}
            className={cn(
              "overflow-auto border-t border-border bg-surface",
              mobile ? "max-h-[45vh]" : "flex h-drawer shrink-0 flex-col",
            )}
          >
            {props.drawer}
          </section>
        ) : null}
      </div>
      {mobile ? props.mobileTabBar : null}
      {mobile && props.sidebar ? (
        <Sheet
          open={state.mobileSheet === "sidebar"}
          onOpenChange={(open) => set({ mobileSheet: open ? "sidebar" : null })}
          title={sidebarTitle}
          side="left"
        >
          {sidebar.place}
        </Sheet>
      ) : null}
      {mobile && props.panel ? (
        <Sheet
          open={state.mobileSheet === "panel"}
          onOpenChange={(open) => set({ mobileSheet: open ? "panel" : null })}
          title={panelTitle}
          side="right"
        >
          {panel.place}
        </Sheet>
      ) : null}
      {sidebar.content}
      {panel.content}
    </div>
  );
}

/** On a phone they are the way to everything that is not the page: as large as a thumb (spec §4). */
const THUMB = "max-md:min-h-touch max-md:min-w-touch";

/** Toggle buttons for the three on-demand regions (⌘B sidebar, ⌘. panel, ⌘J drawer per spec §4). */
export function ShellToggles(props: {
  state: ShellState;
  onStateChange: (s: ShellState) => void;
  hasPanel?: boolean;
  hasDrawer?: boolean;
}) {
  const mobile = useIsMobile();
  const set = (patch: Partial<ShellState>) => props.onStateChange({ ...props.state, ...patch });
  // On a phone the sidebar and panel are sheets with their own transient state.
  const sidebarOn = mobile ? props.state.mobileSheet === "sidebar" : props.state.sidebarOpen;
  const panelOn = mobile ? props.state.mobileSheet === "panel" : props.state.panelOpen;
  const toggleSidebar = () =>
    mobile
      ? set({ mobileSheet: sidebarOn ? null : "sidebar" })
      : set({ sidebarOpen: !props.state.sidebarOpen });
  const togglePanel = () =>
    mobile
      ? set({ mobileSheet: panelOn ? null : "panel" })
      : set({ panelOpen: !props.state.panelOpen });
  return (
    <div className="flex items-center gap-1">
      <IconButton
        label={t("ui.toggleSidebar")}
        className={THUMB}
        aria-pressed={sidebarOn}
        onClick={toggleSidebar}
      >
        <PanelLeft className="size-4" aria-hidden="true" />
      </IconButton>
      {props.hasPanel ? (
        <IconButton
          label={t("ui.togglePanel")}
          className={THUMB}
          aria-pressed={panelOn}
          onClick={togglePanel}
        >
          <PanelRight className="size-4" aria-hidden="true" />
        </IconButton>
      ) : null}
      {props.hasDrawer ? (
        <IconButton
          label={t("ui.toggleDrawer")}
          className={THUMB}
          aria-pressed={props.state.drawerOpen}
          onClick={() => set({ drawerOpen: !props.state.drawerOpen })}
        >
          <PanelBottom className="size-4" aria-hidden="true" />
        </IconButton>
      ) : null}
    </div>
  );
}

/** Shell keyboard bindings (spec §4): ⌘B sidebar, ⌘. panel, ⌘J drawer. */
export function useShellShortcuts(state: ShellState, onStateChange: (s: ShellState) => void): void {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // Somebody nearer has used the key already: ⌘B in a description makes a word bold.
      if (event.defaultPrevented) return;
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
      if (event.key === "b") {
        event.preventDefault();
        onStateChange({ ...state, sidebarOpen: !state.sidebarOpen });
      } else if (event.key === ".") {
        event.preventDefault();
        onStateChange({ ...state, panelOpen: !state.panelOpen });
      } else if (event.key === "j") {
        event.preventDefault();
        onStateChange({ ...state, drawerOpen: !state.drawerOpen });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [state, onStateChange]);
}
