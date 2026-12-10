# Hosting the L400 Remote on your own site

`L400-Remote-web.zip` contains the browser remote as plain static files:

```
L400-Remote-web/
  HEADERS.md      this file (don't upload it)
  l400/           upload this folder's contents to your sub-path
    index.html    the remote
    remote.css
    remote.js
    ftms.js
    history.js
    settings.js
    walk.js
    icon.svg
```

There is no build step and nothing to install. All URLs are relative, so the folder works under any
sub-path. The examples below use `/l400/`. To use another path, rename the folder and change
`/l400` in the snippets.

The firmware installer and the board-settings page are not in this bundle. They stay in the
`L400-Remote.zip` download.

## Requirements

1. **HTTPS.** Browsers only allow Bluetooth on `https://` (or `localhost`).
2. **A trailing slash.** Serve the remote at `/l400/` or `/l400/index.html`, and redirect `/l400` to
   one of them. At `/l400` without the slash, the browser looks for `/remote.js` instead of
   `/l400/remote.js` and the page breaks. Cloudflare does this redirect for you. The Next.js snippet
   below includes it.
3. **The headers below** on every response under `/l400/`.
4. **No third-party scripts on `/l400/`** (see [Rules for the rest of the site](#rules-for-the-rest-of-the-site)).

## Headers

| Header | Value | Why |
|---|---|---|
| `Content-Security-Policy` | see the snippets | Only the remote's own files may run or load. No inline code, no other sites, no network requests. |
| `Permissions-Policy` | `bluetooth=(self)`, everything else off | The page may use Bluetooth. Embedded content can't, and nothing gets the camera, mic, location, USB or serial ports. |
| `Referrer-Policy` | `no-referrer` | Links out of the remote don't reveal it. |
| `X-Content-Type-Options` | `nosniff` | The browser trusts the `Content-Type` and doesn't guess it. Serve `.js` as `text/javascript` and `.css` as `text/css`. |
| `X-Frame-Options` | `DENY` | No other site can frame the remote to trick taps onto START. `frame-ancestors 'none'` in the CSP does the same in current browsers. |
| `Cross-Origin-Opener-Policy` | `same-origin` | Windows the remote opens can't script it, and it can't script them. |
| `Cache-Control` | `no-cache` | Not a security header. Browsers check for a new version on every visit, so an update never mixes old and new files. |

The remote's own end-to-end test serves the bundle under exactly the Cloudflare headers below, so
they are known to work.

### Cloudflare (`_headers`)

For Cloudflare Pages, or Workers with static assets. Add this to the `_headers` file at the root of
your build output:

```
/l400/*
  Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
  Permissions-Policy: bluetooth=(self), camera=(), microphone=(), geolocation=(), usb=(), serial=(), hid=(), payment=()
  Referrer-Policy: no-referrer
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  Cross-Origin-Opener-Policy: same-origin
  Cache-Control: no-cache
```

If a broader rule such as `/*` also sets a `Content-Security-Policy`, Cloudflare joins the two values
and the browser enforces both policies. Remove the site-wide policy for this path by adding
`! Content-Security-Policy` as the first line under `/l400/*`, before the new value.

### Next.js (`headers()`)

Put the remote's files in `public/l400/`, then add this to `next.config.js`. In
`next.config.mjs` or `next.config.ts`, use `export default` instead of `module.exports`.

```js
const l400Headers = [
  { key: 'Content-Security-Policy', value: "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" },
  { key: 'Permissions-Policy', value: "bluetooth=(self), camera=(), microphone=(), geolocation=(), usb=(), serial=(), hid=(), payment=()" },
  { key: 'Referrer-Policy', value: "no-referrer" },
  { key: 'X-Content-Type-Options', value: "nosniff" },
  { key: 'X-Frame-Options', value: "DENY" },
  { key: 'Cross-Origin-Opener-Policy', value: "same-origin" },
  { key: 'Cache-Control', value: "no-cache" },
];

module.exports = {
  async headers() {
    return [{ source: '/l400/:path*', headers: l400Headers }];
  },
  async redirects() {
    // Next.js doesn't serve index.html for a folder, and the remote needs the trailing slash.
    return [{ source: '/l400', destination: '/l400/index.html', permanent: false }];
  },
};
```

With the default `trailingSlash: false`, `/l400/` first redirects to `/l400` and then to
`/l400/index.html`.

If a later entry in `headers()` matches `/l400/...` and sets the same header, it overrides these
values. Keep this entry last, or make the other entries skip `/l400`. Middleware that sets a CSP
(for example with a nonce) must skip `/l400` in its `matcher`. Otherwise the browser enforces both
policies.

## Rules for the rest of the site

The remote shares an origin with the rest of your site. A script anywhere on that origin can read
the remote's page, and a script on the remote's path can read your site's cookies and storage.
The CSP above protects the remote itself. These rules protect everything around it:

- **Session cookies are `HttpOnly`, `Secure` and `SameSite=Lax`.** `HttpOnly` keeps them away from
  page scripts. Cookie `Path` is not a security boundary, so don't rely on scoping cookies away from
  `/l400/`. The `__Host-` name prefix is a good extra (it requires `Secure`, `Path=/` and no `Domain`).
- **No third-party scripts on `/l400/`**: no analytics, tag managers, chat widgets, A/B testing or
  ad scripts. The CSP blocks them anyway, but a blocked script still means a broken feature and
  console errors.
- **Turn off anything that rewrites the HTML on `/l400/`.** On Cloudflare that means Rocket Loader,
  Email Address Obfuscation, Zaraz, automatic Web Analytics injection and JavaScript Detections. Use
  a Configuration Rule for the path. Rocket Loader in particular rewrites the `<script>` tag and
  stops the remote from loading.
- **The remote sets no cookies and makes no network requests.** It talks only to the treadmill,
  over Bluetooth.

## Checking a deployment

1. Open `https://your-site/l400/?demo` in Chrome or Edge. The demo connects to a simulated treadmill.
   Press START and STOP.
2. Open DevTools and check the Console. It should show no errors, in particular no
   `Refused to load` or `Refused to apply` messages from the CSP.
3. In the Network panel, check that `remote.js` and `ftms.js` are served as `text/javascript`,
   `remote.css` as `text/css`, and that each response carries the headers above.
