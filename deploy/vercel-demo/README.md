# Perch demo for Vercel

The real Perch in one container, filled with made-up data, behind an access code.

- **Real:** chat, threads, reactions, projects, the editor, git, terminals, previews and the board.
- **Scripted:** AI replies and the coding agent. They say so in every reply. No AI key is used.
- **Temporary:** every start is a fresh workspace. Changes are lost when the demo goes idle or is redeployed.

## Put it on Vercel

[Deploy the demo](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2F12burb%2Fperch%2Ftree%2Fperch-demo%2Fdeploy%2Fvercel-demo&project-name=perch-demo&repository-name=perch-demo&env=DEMO_CODE&envDescription=The%20access%20code%20visitors%20type.%20At%20least%2012%20characters%2C%20not%20used%20anywhere%20else.)

Vercel copies this folder into a new repository of yours and asks for one setting, `DEMO_CODE`: the
access code, at least 8 characters, better 12 or more. Without it the demo stays closed. To change
it later, edit it in the project's Settings, then redeploy; everybody has to type the new one.

## Settings

| Name | What it does |
| --- | --- |
| `DEMO_CODE` | The access code. Required. |
| `DEMO_IDLE_MINUTES` | Pause after this long with nobody clicking or typing (default 10). It saves free hours. |

To run another version of Perch, change `PERCH_COMMIT` in `Dockerfile.vercel`.

## Good to know

- The code is checked on the server before Perch is even started. Five wrong tries from one address,
  or 40 in all, close the door for ten minutes. The count is kept per running copy.
- Everybody with the code shares one workspace and can use its terminals, so give it to people you trust.
- Everybody uses one shared account, so its password and sign-in can't be changed in the demo.
- Search engines are asked not to list it.
- Perch gives previews an address of their own. The demo has one address, so the browser runs each
  previewed page in a sandbox that cannot reach Perch. A page with several script files, live reload,
  and picking an element in the preview may not work there.
- Vercel's free plan has a monthly allowance shared by all of an account's projects.
