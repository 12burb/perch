# perch-inspector

Tags every JSX element with the file, line and column it was written at, while you develop:

```html
<button data-perch-src="src/components/Button.tsx:42:7">Subscribe</button>
```

[Perch](https://github.com/12burb/perch)'s inspector reads that attribute. With it, a click in a preview
names the file for an agent, opens it at the line, and writes a changed text or class list back to it.
Production builds are left alone.

```js
// vite.config.js
import { perchInspector } from "perch-inspector/vite";
export default { plugins: [perchInspector()] };
```

```js
// next.config.mjs — for `next dev --webpack`
import { withPerchInspector } from "perch-inspector";
export default withPerchInspector({ /* your config */ });
```

```js
// webpack.config.js, in development
module.exports = {
  module: {
    rules: [
      { test: /\.(jsx|tsx)$/, exclude: /node_modules/, enforce: "pre", use: ["perch-inspector/webpack"] },
    ],
  },
};
```

The path in the attribute starts at Vite's or webpack's root. When that is a directory of the project
rather than the project itself, say where the project is: `perchInspector({ root: "/path/to/project" })`.

**It is not on npm yet.** [`docs/inspector.md`](https://github.com/12burb/perch/blob/main/docs/inspector.md)
says how to build and install it from a Perch checkout.

In this repository the workspace is `@perch/inspector`. It also holds the client that the preview proxy
puts in a page and the edit that writes a tweak to its file, and neither is in the package.
