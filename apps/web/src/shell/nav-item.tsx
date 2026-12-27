import { SidebarItem, type SidebarItemProps } from "@perch/ui";
import { AppLink } from "../components/app-link.tsx";

/** A sidebar item that leads somewhere in the app. */
export function NavItem(props: Omit<SidebarItemProps, "href" | "renderLink"> & { href: string }) {
  return <SidebarItem {...props} renderLink={(link) => <AppLink {...link} />} />;
}
