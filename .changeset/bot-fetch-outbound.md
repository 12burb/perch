---
"@perch/api": patch
---

A bot's `http_fetch` goes through the address-checked outbound fetch (ADR-0173) like every other
member-supplied URL. It used to check only the URL as written and then follow redirects freely, so
a public name that resolved to a private address, a public page that redirected to the metadata
service, or an IPv4-mapped IPv6 literal reached the api's own network. The answer is now also
capped at 2 MiB instead of being read whole, and `PERCH_OUTBOUND_ALLOW_PRIVATE` applies to it.
