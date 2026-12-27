import { Link, useRouter } from "@tanstack/react-router";
import type { AnchorHTMLAttributes } from "react";
import { linkOf } from "../lib/push.ts";

/** What this origin serves that is not a page of the app: the api's own, and a preview. */
const NOT_A_PAGE = /^\/(api|p)\//;

/**
 * A link to an address of this Perch: the router follows it, so the page, its socket and what was
 * being typed stay (spec §4 "route transitions under 100 ms"). An address that is no page of the app
 * is the browser's to follow, and so is every one of them where there is no router.
 */
export function AppLink(
  props: Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href"> & { href: string },
) {
  const { href, ...rest } = props;
  const router = useRouter({ warn: false });
  if (!router || NOT_A_PAGE.test(href)) return <a href={href} {...rest} />;
  // Whether it is where somebody is now is for whoever draws the link to say, and exact.
  return <Link {...linkOf(href)} activeOptions={{ exact: true, includeHash: true }} {...rest} />;
}
