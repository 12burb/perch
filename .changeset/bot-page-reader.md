---
"@perch/api": patch
---

Reading a page for a bot's `http_fetch` takes time in proportion to the page. A page full of unclosed
`<` or `<script` was matched against itself at every one, so two megabytes of it, from any site a
bot was asked to look at, held the whole api for minutes.
