// @perch/ui — Tokens, themes, shadcn base, and the Perch components (spec §4). MIT.
//
// A component that carries an i18n fragment stays off this barrel and behind its own subpath
// (`@perch/ui/blocks`, `/session`, `/diff`), so the fragment's strings load with the chunk that
// needs them rather than with the first paint (ADR-0085). `@perch/ui/virtual-list` is off it for
// the same reason with a library instead of strings: the virtualizer belongs to the screens that
// have long lists, not to the first paint (ADR-0113). `@perch/ui/composer` is off it because what
// this file names lands in the entry chunk, and only a chat or a session has something to write in;
// `@perch/ui/editor-group` and `@perch/ui/drawer` because only an open project has either; and
// `@perch/ui/palette` because nobody presses ⌘K before there is a page.
export const packageName = "@perch/ui";

export {
  Dialog,
  type DialogProps,
  Sheet,
  Tooltip,
  TooltipProvider,
} from "./components/overlays.tsx";
export {
  Avatar,
  Badge,
  BotBadge,
  Button,
  type ButtonProps,
  badgeVariants,
  buttonVariants,
  Field,
  IconButton,
  Input,
  Kbd,
  Label,
  Separator,
  Textarea,
  VisuallyHidden,
} from "./components/primitives.tsx";
export { ScrollText } from "./components/scroll-text.tsx";
export { getLocale, type Locale, type MessageKey, setLocale, t } from "./i18n/index.ts";
export type { PaletteCommand } from "./shell/command-palette.tsx";
export { EmptyState } from "./shell/empty-state.tsx";
export { type MobileTab, MobileTabBar } from "./shell/mobile-tab-bar.tsx";
export { useCommandPaletteShortcut } from "./shell/palette-key.ts";
export { Panel } from "./shell/panel.tsx";
export { Peek } from "./shell/peek.tsx";
export { RAIL_MODES, Rail, type RailMode, type RailProps } from "./shell/rail.tsx";
export {
  MOBILE_QUERY,
  Shell,
  type ShellProps,
  type ShellState,
  ShellToggles,
  useIsMobile,
  useShellShortcuts,
} from "./shell/shell.tsx";
export {
  Sidebar,
  SidebarItem,
  type SidebarItemProps,
  type SidebarLinkProps,
  SidebarSection,
} from "./shell/sidebar.tsx";
export {
  applyTheme,
  type Density,
  getTheme,
  initTheme,
  type ThemeName,
  type ThemeState,
  useTheme,
} from "./theme.ts";
export { cn } from "./utils.ts";
