# @perch/preview

Port discovery, preview proxy, inspector injection, share links (spec §5.6).

`previewUrl` is the one place a preview's address is made. It gives none on Perch's own origin, and
null when an instance has nowhere else to put one (ADR-0197). `downstreamHeaders` is what of a dev
server's answer reaches the browser, on both lanes. How it looks from outside is
[`docs/previews.md`](../../docs/previews.md).
