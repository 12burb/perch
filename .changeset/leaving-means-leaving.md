---
"@perch/api": minor
"@perch/web": minor
"@perch/runner": patch
"@perch/db": patch
"@perch/events": patch
"@perch/ui": patch
"@perch/api-client": patch
---

Leaving a workspace, or being removed from it, now ends everything the membership gave, at once: your
places in its channels, terminals and the shells behind them, connected computers, unused invites to
you and from you, keys that speak as you, and notifications. A runner that is away at that moment ends
the shells when it is back. An invite back no longer reopens the private channels you used to be in.
Bot API tokens end with whoever minted them: if a bot stops answering after somebody has left, its card
in Settings says which token ended and why; mint it a new one there.

Settings lists the invites nobody has used yet, with Cancel beside each. Joining ends the other invites
for that address, an invite never gives more than its sender could give today, and inviting somebody
who is already a member is refused: change their role instead.

Signing out, signing out everywhere, and revoking an api token close the live connections they had
opened, terminals included. Pull the runner image together with the api's.
