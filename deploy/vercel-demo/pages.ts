/** The demo's own pages. They carry nothing of Perch's app or data. */

const page = (title: string, body: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>${title}</title><style>
:root{color-scheme:light dark;--bg:#f6f5f2;--card:#fff;--fg:#1d1c1a;--muted:#66625b;--line:#dcd8d0;--go:#1f5f4a;--bad:#a3261c}
@media (prefers-color-scheme:dark){:root{--bg:#161614;--card:#201f1d;--fg:#f0eee9;--muted:#a8a39a;--line:#38352f;--go:#7cc9ad;--bad:#ff9b8f}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:1rem;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif}
main{width:min(25rem,100%);background:var(--card);border:1px solid var(--line);border-radius:12px;padding:1.75rem}
h1{font-size:1.35rem;margin:0 0 .5rem}p{margin:0 0 1rem;color:var(--muted)}label{display:block;font-weight:600;margin-bottom:.35rem}
input{width:100%;font:inherit;padding:.6rem .7rem;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:inherit}
button,a.go{display:inline-block;margin-top:1rem;font:inherit;font-weight:600;padding:.6rem 1.1rem;border:0;border-radius:8px;background:var(--go);color:var(--card);cursor:pointer;text-decoration:none}
:focus-visible{outline:3px solid var(--go);outline-offset:2px}[role=alert]{color:var(--bad);font-weight:600}
</style></head><body><main>${body}</main></body></html>`;

export const codePage = (problem?: string) =>
  page(
    "Perch demo",
    `<h1>Perch demo</h1><p>Enter the access code to look around.</p>${problem ? `<p role="alert">${problem}</p>` : ""}
<form method="post" action="/__demo/enter"><label for="code">Access code</label>
<input id="code" name="code" type="password" autocomplete="off" required autofocus><button>Open the demo</button></form>`,
  );

export const setupPage = (min: number) =>
  page(
    "Perch demo",
    `<h1>This demo is closed</h1><p>Its owner still has to set DEMO_CODE, at least ${min} characters, in the project's environment variables on Vercel, and then redeploy.</p>`,
  );

export const startingPage = () =>
  page(
    "Starting the Perch demo",
    `<h1>Starting Perch…</h1><p id="note" role="status">A fresh copy with sample data is being set up. This page opens it by itself.</p>
<script>(async()=>{for(let i=0;i<9;i++){try{const r=await fetch("/__demo/ready");if((await r.json()).ready){location.reload();return}}catch{}await new Promise(d=>setTimeout(d,1500))}
document.getElementById("note").textContent="Perch did not start. Reload this page to try again."})()</script>`,
  );

export const pausedPage = () =>
  page(
    "Perch demo paused",
    `<h1>The demo is paused</h1><p>Nobody used it for a while, so it stopped to save the free hosting hours. If it stays paused, the next visit starts from fresh sample data.</p><a class="go" href="/">Carry on</a>`,
  );
