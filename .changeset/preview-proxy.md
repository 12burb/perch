---
"@perch/api": minor
"@perch/runner": minor
"@perch/preview": minor
"@perch/events": minor
"@perch/templates": minor
"@perch/cli": minor
"@perch/desktop": minor
"@perch/api-client": minor
---

Previews show the project they belong to and work for more kinds of app.

- An app that signs people in now works inside a preview: its own cookies and its own `Authorization`
  header reach the dev server. Perch's never do.
- The Preview tab lists what the project itself is serving, and no longer everything else on the machine,
  another project's app or Perch. Start says who has the port when something else does. On your laptop, start
  the dev server in the project's directory (Perch's terminal does) for its preview to be there.
- Projects made from the same starter get a port each, so they can run at the same time.
- A dev server in a hosted runner no longer needs `--host`, and Vite no longer answers "Blocked request".
  One that listens only on `::1` opens too.
- Two people whose laptops both have a dev server on the same port each see their own.
- A page that takes longer than ten seconds, or an event stream with nothing to say, is not cut off. Large
  uploads through a laptop arrive whole, an upload has as long as it takes, and a slow browser no longer
  fills Perch's memory with a large download. A model behind `/v1` may think for as long as it likes too.
- Rails, Django and Helmet apps show in the Preview tab instead of an empty frame, and an app behind https
  is told so.
- Live connections (GraphQL subscriptions, socket.io) through a laptop no longer lose their first messages,
  and pages load in the Preview tab as they arrive, in whatever encoding they are in.

**Worth knowing when you upgrade.** Take the runner image together with the api's, and the new CLI on
laptops that connect: an older runner keeps working without the new checks. A share link made through the API
without `"public": true` is now for the workspace's members, as the API always said, and asks them to sign
in; the web app's links are for anyone, as before. Somebody who may not open a preview gets a 404 where it
was a 403. Expired share links leave the list.
