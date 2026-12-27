---
"@perch/api": minor
"@perch/web": minor
"@perch/cli": patch
"@perch/desktop": patch
"@perch/ui": patch
"@perch/api-client": minor
---

**You can reset a forgotten password, and change the one you have.** "Forgot your password?" on the
sign-in page mails you a link to set a new one, and Settings → Security has a form to change it. A
reset signs you out everywhere and a change everywhere else, at once. A Perch without a mail server
says that it cannot send a link, and who can set one up.

**A Perch that is restarting no longer looks like one that signed you out.** You stay on your page
during an upgrade, and a tab you have just opened offers to try again. The sign-in form says when there
were too many tries or no answer, in place of calling your password wrong.

**Bots can be found, edited and deleted.** The Bots tab lists your workspace's bots, and each bot's card
in the settings has Edit and Delete and shows what it may spend in a day.

Also:

- The audit log, spending and budgets name people and bots in place of ids, and you pick whose budget
  it is from a list. The days you filter the log by are the days the table shows.
- A budget can be typed as `2.50` or `2,50`. An amount that cannot be read is an error, never "no limit",
  and clearing how long the audit log is kept no longer keeps it for ever.
- The policy box cannot be saved when the policy did not load.
- "Saved" and "works" go away when the next save or test fails, and notifications show as on only when
  Perch can really send them.
- After connecting a service you come back to the workspace you started in. "Use my own app" is empty
  again for the next service.
- After signing in you only ever go to a page of your own Perch.
- The language and time zone are gone from your profile, because nothing used them yet.

For scripts: `GET /api/instance` has `mail`, and `PATCH /api/me` answers `422` for a time zone or a
language that does not exist. `/api/auth/change-password` always signs the other sessions out.
