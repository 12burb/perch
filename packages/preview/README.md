# @perch/preview

Port discovery, preview proxy, inspector injection, share links (spec §5.6).

`previewUrl` is the one place a preview's address is made. It gives none on Perch's own origin, and
null when an instance has nowhere else to put one (ADR-0197). `upstreamHeaders` is what of a browser's
request reaches the dev server and `downstreamHeaders` what of its answer reaches the browser, on both
lanes: what is the app's, and nothing of Perch's (ADR-0209). `ask` makes the request, for the api and for
the runner, and reads the answer as fast as somebody takes it and no faster. A ticket (`ticket.ts`) lets
a member in where their session cookie does not reach, and ends with the session or api token it was
minted for. How it looks from outside is [`docs/previews.md`](../../docs/previews.md).
