# express-static-l10n

[![npm version](https://img.shields.io/npm/v/express-static-l10n.svg)](https://www.npmjs.com/package/express-static-l10n)

Localize existing static HTML at request time with Express—without moving the
site into a template engine or shipping a browser translation runtime.

```html
<h1 data-i18n="home.title">Welcome</h1>
```

The middleware negotiates a locale, loads JSON catalogs, safely replaces text
and explicitly selected attributes, sets the HTTP language metadata, and then
sends the HTML. Other files continue to be served by `express.static()`.

## Install

```sh
npm install express-static-l10n express
```

Node.js 22 or newer, Express 4.22.2+, and Express 5.2.1+ are supported. The
package is ESM-only.

## Quick start

```js
import { fileURLToPath } from "node:url";

import express from "express";
import {
  FileSizeLimitError,
  jsonDirectory,
  localizedStatic
} from "express-static-l10n";

const app = express();
const publicRoot = fileURLToPath(new URL("./public", import.meta.url));
const localeRoot = fileURLToPath(new URL("./locales", import.meta.url));

app.use(localizedStatic({
  root: publicRoot,
  locales: ["en", "ko"],
  defaultLocale: "en",
  catalog: jsonDirectory({
    root: localeRoot
  })
}));

// The localization middleware deliberately ignores non-HTML assets.
app.use(express.static(publicRoot));

app.use((error, _request, response, next) => {
  if (error instanceof FileSizeLimitError) {
    response.status(413).json({ code: error.code });
    return;
  }
  next(error);
});

app.listen(3000);
```

With no bundles, catalogs are stored as one file per locale:

```text
locales/
  en.json
  ko.json
```

```json
{
  "home": {
    "title": "Welcome"
  }
}
```

Locale detection checks `?lang=` / `?locale=`, the `locale` cookie, the optional
account language, `Accept-Language`, and finally `defaultLocale`. The order and names are configurable.

Tags are canonicalized, matched exactly, then shortened one subtag at a time.
For example, `zh-Hant-TW` selects `zh-Hant` before a different Chinese script.
If no shortened tag matches, the first supported locale with the same base
language is used. An unmatched query, cookie, or header candidate falls through to the next
source or `defaultLocale`. An unsupported account locale uses the configured fallback.

`Accept-Language` candidates are ordered by quality. Wildcards, invalid quality
values, and `q=0` entries do not supply a candidate; they do not exclude locales
from a broader language match or the application's default fallback.

A runnable version of this setup, with English and Korean catalogs, lives in
[`examples/basic-site`](./examples/basic-site/README.md).

## HTML contract

Text is replaced by `data-i18n`:

```html
<h1 data-i18n="home.title">Source-language fallback</h1>
```

Attributes are opt-in. A bare attribute name uses the element's `data-i18n`
key; `attribute:key` selects a different key.

```html
<input
  data-i18n="search.placeholder"
  data-i18n-attr="placeholder aria-label"
  placeholder="Search"
  aria-label="Search"
>

<img
  data-i18n-attr="alt:hero.description title:hero.tooltip"
  alt="Source description"
>
```

Only `alt`, `aria-label`, `content`, `placeholder`, `title`, and `value` are
translatable by default. Translation values are always serialized as text or
attribute values; HTML injection is not supported. Text bindings are rejected
on raw-text elements such as `script`, `style`, and `iframe`, and `content`
cannot be translated on a `meta` element with `http-equiv`.

Small, explicit interpolation uses JSON parameters:

```html
<p
  data-i18n="hello"
  data-i18n-params='{"name":"Kim"}'
>Hello</p>
```

```json
{ "hello": "Hello, {{name}}!" }
```

Malformed parameter JSON is an error. ICU messages, plural rules, and HTML
translations are intentionally outside the package's scope.

## Bundles

A page can declare ordered bundles:

```html
<meta name="i18n-bundles" content="common,home">
```

The default directory layout becomes:

```text
locales/
  en/
    common.json
    home.json
  ko/
    common.json
    home.json
```

Objects are merged deeply in declaration order; a later bundle replaces an
earlier string or subtree. Programmatic `bundles` are loaded before page
bundles. Missing locale bundles fall back per key to `fallbackLocale` (or
`defaultLocale`).

## Options

```ts
localizedStatic({
  root: "./public",
  locales: ["en", "ko", "fr"],
  defaultLocale: "en",
  fallbackLocale: "en",
  catalog: jsonDirectory({
    root: "./locales",
    onError: "throw",
    maxBytes: 1_048_576,
    maxBundles: 32
  }),
  bundles: ["common"],
  detect: {
    order: ["query", "cookie", "account", "header"],
    query: ["lang"],
    cookie: ["locale"]
  },
  persistCookie: { name: "locale", maxAgeSeconds: 2_592_000 },
  missingKey: "source",
  cache: { maxEntries: 100, ttlMs: 60_000 },
  maxHtmlBytes: 2_097_152,
  maxBundles: 32,
  fallthrough: true
});
```

- `missingKey: "source"` keeps the original HTML; `"key"` displays the key;
  `"error"` fails the request.
- `locales` must contain unique, valid BCP 47 language tags.
- `jsonDirectory({ onError: "throw" })` surfaces invalid JSON and permission
  errors. `"stale"` keeps the last successfully parsed snapshot after a later
  failure. A first failure still throws.
- `cache: false` disables HTML/response caching. Otherwise both caches are
  LRUs bounded by entry count. Catalog versions and HTML file revisions
  invalidate transformed output. File revisions include identity, change time,
  modification time, and size, so equal-size atomic replacements with preserved
  modification times are detected.
- HTML input defaults to a 2 MiB per-file limit and `jsonDirectory` catalogs to
  1 MiB per file. `maxHtmlBytes` and `jsonDirectory({ maxBytes })` must be
  positive safe integers. Oversized input throws `FileSizeLimitError` with
  stable code `ERR_FILE_SIZE_LIMIT`; map it to HTTP 413 in your Express error
  handler if that is the desired application policy. Catalog `onError: "stale"`
  may serve the last good snapshot after a later file exceeds its limit.
- At most 32 unique configured and page-declared bundles are loaded for one
  response by default. Set `maxBundles` on both the middleware and
  `jsonDirectory` when choosing another bounded fan-out.
- The returned middleware has `clearCache()`, which also clears a catalog
  provider that exposes the same method.
- Provide `getAccountLocale(request)` to read the language from an account
  loaded by earlier Express middleware. By default the query and browser cookie
  take precedence, then the account, then `Accept-Language`. Return null or
  undefined for a guest. An unsupported account language selects `fallbackLocale`
  (or `defaultLocale` when omitted). With this source enabled, responses send
  `Vary: *` and only explicit query or cookie choices are persisted.
- `persistCookie` appends a `Path=/; SameSite=Lax` cookie. Existing `Set-Cookie`
  and `Vary` headers are preserved. `maxAgeSeconds` must be a non-negative safe
  integer.
- `fallthrough: false` returns a neutral 404 for missing HTML. The default calls
  the next middleware.
- `translatableAttributes` replaces the default attribute allowlist; unsafe and
  URL-bearing attributes are still rejected.
- `index` sets the directory index file name (default `index.html`) or `false`
  to disable index resolution. `dotfiles: true` serves paths whose segments
  begin with a dot, which are hidden by default.

## HTTP and filesystem behavior

Only `GET` and `HEAD` requests resolving to `.html` files are handled.
Directory requests may resolve to `index.html`. An existing, contained HTML
index at `/guide` redirects with HTTP 301 to `/guide/` before localization, so
relative assets resolve beneath that directory. Mount prefixes, encoded paths,
and query strings are preserved. Missing or disabled indexes do not redirect.
Dotfiles are hidden by default, decoded traversal is rejected, and HTML or
catalog symlinks cannot escape their configured roots.

Responses include `Content-Language`. `Vary: Cookie, Accept-Language` is
appended when those detectors are enabled.

File-size checks use metadata from the same open file used for reading. Reads
stop at the configured ceiling if a file grows, and concurrent file changes are
rejected rather than cached. The limits bound individual inputs; total request
cost still depends on bundle count, document structure, translation count, and
the custom catalog provider, if any. These limits do not cap translated output,
total cache bytes, or document nesting depth. Metadata-based file revisions are
not content hashes; use `clearCache()` when deployment storage cannot reliably
report file changes.

## Non-goals

The package does not provide a client runtime, template engine, remote
translation API, build-time generator, authentication integration, automatic
translation, SEO URL generation, canonical/hreflang rewriting, ICU/plural rules, or
`data-i18n-html`.

## Development

```sh
npm install
npm run verify
npm run benchmark:quick
```

The integration suite runs the same middleware against Express 4 and 5.
`npm run benchmark` measures transform cost at 100, 1,000, and 10,000 bound
elements using fixed synthetic input. Compare runs on the same machine and
Node.js version; it excludes filesystem and catalog-provider I/O.

Implementation rationale and the full behavior matrix are recorded in the
[design notes](./docs/design-notes.md).

See [CONTRIBUTING.md](./CONTRIBUTING.md) before changing the HTML or middleware
contract. Report vulnerabilities privately as described in
[SECURITY.md](./SECURITY.md).

## Related projects

- [vite-deploy-continuity](https://github.com/seoulpro/vite-deploy-continuity) — serving
  built assets coherently across deployments of the same static site.
- [playwright-render-contract](https://github.com/seoulpro/playwright-render-contract) —
  verifying the localized HTML renders and behaves as intended.

## License

[MIT](./LICENSE)
