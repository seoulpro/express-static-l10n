import {
  mkdtemp,
  mkdir,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import express5, { type Express } from "express";
import express4 from "express4";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  FileSizeLimitError,
  jsonDirectory,
  localizedStatic
} from "../src/index.js";

const temporaryDirectories: string[] = [];
let siteRoot: string;
let catalogRoot: string;

async function makeTemporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

beforeEach(async () => {
  siteRoot = await makeTemporaryDirectory("express-static-site-");
  catalogRoot = await makeTemporaryDirectory("express-static-catalog-");
  await mkdir(join(siteRoot, "docs"));
  await writeFile(
    join(siteRoot, "index.html"),
    `<!doctype html>
    <html lang="en">
      <head><title data-i18n="site.title">Example</title></head>
      <body>
        <main>
          <h1 data-i18n="home.title">Welcome</h1>
          <p data-i18n="shared">Shared fallback</p>
          <input
            placeholder="Search"
            data-i18n-attr="placeholder:search.placeholder aria-label:search.label"
          >
        </main>
      </body>
    </html>`
  );
  await writeFile(
    join(siteRoot, "docs", "index.html"),
    `<html><body><h1 data-i18n="docs.title">Docs</h1></body></html>`
  );
  await writeFile(join(siteRoot, "app.js"), "console.log('asset');");
  await writeFile(
    join(catalogRoot, "en.json"),
    JSON.stringify({
      site: { title: "Example" },
      home: { title: "Welcome" },
      shared: "Shared fallback",
      docs: { title: "Documentation" },
      search: { placeholder: "Search", label: "Search site" }
    })
  );
  await writeFile(
    join(catalogRoot, "ko.json"),
    JSON.stringify({
      site: { title: "예시" },
      home: { title: "환영합니다" },
      docs: { title: "문서" },
      search: { placeholder: "검색", label: "사이트 검색" }
    })
  );
});

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true }))
  );
});

function addLocalizedMiddleware(app: Express): Express {
  app.use(
    localizedStatic({
      root: siteRoot,
      locales: ["en", "ko"],
      defaultLocale: "en",
      catalog: jsonDirectory({ root: catalogRoot })
    })
  );
  app.use((_request, response) => {
    response.status(418).send("fallthrough");
  });
  return app;
}

describe.each([
  ["Express 5", () => express5(), express5.static],
  ["Express 4", () => express4(), express4.static]
] as const)("%s integration", (_name, createApp, serveStatic) => {
  it("negotiates browser, account and header preferences for the same URL", async () => {
    const app = createApp();
    let reads = 0;
    app.use(
      localizedStatic({
        root: siteRoot,
        locales: ["en", "ko"],
        defaultLocale: "ko",
        fallbackLocale: "en",
        catalog: jsonDirectory({ root: catalogRoot }),
        persistCookie: { name: "locale" },
        getAccountLocale(req) {
          reads++;
          return req.get("X-Profile-Language");
        }
      })
    );
    const browser = await request(app)
      .get("/?lang=ko")
      .set("Cookie", "locale=en")
      .set("X-Profile-Language", "en")
      .expect(200);
    expect(browser.headers["content-language"]).toBe("ko");
    expect(browser.headers["set-cookie"]).toBeDefined();
    await request(app)
      .get("/")
      .set("Cookie", "locale=en")
      .set("X-Profile-Language", "ko")
      .expect("content-language", "en");
    expect(reads).toBe(0);
    for (const [profile, expected] of [
      ["en-US", "en"],
      ["ko", "ko"],
      ["fr", "en"],
      ["", "ko"]
    ] as const) {
      const res = await request(app)
        .get("/")
        .set("X-Profile-Language", profile)
        .set("Accept-Language", "ko")
        .expect("content-language", expected);
      expect(res.headers.vary).toBe("*");
      expect(res.headers["set-cookie"]).toBeUndefined();
      expect(res.text).toContain(`<html lang="${expected}">`);
    }
  });

  it("serves localized static HTML", async () => {
    const response = await request(addLocalizedMiddleware(createApp()))
      .get("/")
      .set("Accept-Language", "ko-KR, en;q=0.8")
      .expect(200);

    expect(response.headers["content-language"]).toBe("ko");
    expect(response.headers.vary).toContain("Cookie");
    expect(response.headers.vary).toContain("Accept-Language");
    expect(response.text).toContain('<html lang="ko">');
    expect(response.text).toContain(">환영합니다</h1>");
    expect(response.text).toContain(">Shared fallback</p>");
    expect(response.text).toContain('placeholder="검색"');
  });

  it.each(["get", "head"] as const)(
    "redirects mounted directory indexes for %s while preserving queries",
    async (method) => {
      await mkdir(join(siteRoot, "guide notes"));
      await writeFile(
        join(siteRoot, "guide notes", "index.html"),
        '<link rel="stylesheet" href="style.css"><h1 data-i18n="docs.title">Docs</h1>'
      );
      await writeFile(
        join(siteRoot, "guide notes", "style.css"),
        "h1 { color: red; }"
      );
      const app = createApp();
      app.use(
        "/site",
        localizedStatic({
          root: siteRoot,
          locales: ["en", "ko"],
          defaultLocale: "en",
          catalog: jsonDirectory({ root: catalogRoot })
        })
      );
      app.use("/site", serveStatic(siteRoot));
      const target = "/site/guide%20notes/?lang=ko&next=%2Fhome%3Fq%3D1";
      const response = await request(app)
        [method]("/site/guide%20notes?lang=ko&next=%2Fhome%3Fq%3D1")
        .expect(301);
      expect(response.headers.location).toBe(target);
      if (method === "head") {
        expect(response.text).toBeUndefined();
      }

      const page = await request(app).get(target).expect(200);
      expect(page.headers["content-language"]).toBe("ko");
      expect(page.text).toContain(">문서</h1>");
      const cssPath = new URL(
        "style.css",
        new URL(target, "https://example.invalid")
      ).pathname;
      await request(app).get(cssPath).expect(200, "h1 { color: red; }");
    }
  );

  it.each(["/%2Fdocs", "/%2F%2Fdocs"])(
    "keeps the directory redirect for %s on the current origin",
    async (path) => {
      const app = addLocalizedMiddleware(createApp());
      const query = "?next=https%3A%2F%2Fexample.org%2F";
      const response = await request(app).get(`${path}${query}`).expect(301);
      const location = response.headers.location;
      expect(location).toBe(`${path}/${query}`);
      if (location === undefined) {
        throw new Error("Missing redirect location");
      }
      const target = new URL(location, "https://example.invalid");
      expect(target.origin).toBe("https://example.invalid");
      await request(app).get(`${target.pathname}${target.search}`).expect(200);
    }
  );

  it("does not redirect missing indexes, disabled indexes, or paths outside the root", async () => {
    await mkdir(join(siteRoot, "empty"));
    const outside = await makeTemporaryDirectory("express-static-outside-");
    await writeFile(join(outside, "index.html"), "<p>private</p>");
    await symlink(outside, join(siteRoot, "external"));
    const app = addLocalizedMiddleware(createApp());
    for (const path of ["/empty", "/external", "/%2e%2e%2fexternal"]) {
      const response = await request(app).get(path).expect(418);
      expect(response.headers.location).toBeUndefined();
    }
    await request(app).get("/docs/index.html").expect(200);

    const noIndex = createApp();
    noIndex.use(
      localizedStatic({
        root: siteRoot,
        locales: ["en"],
        defaultLocale: "en",
        catalog: jsonDirectory({ root: catalogRoot }),
        index: false
      })
    );
    noIndex.use((_request, response) =>
      response.status(418).send("fallthrough")
    );
    const disabled = await request(noIndex).get("/docs?lang=ko").expect(418);
    expect(disabled.headers.location).toBeUndefined();
  });

  it("reloads replaced HTML without changing its size or modification time", async () => {
    const file = join(siteRoot, "index.html");
    const replacement = join(siteRoot, "replacement.html");
    const timestamp = new Date("2020-01-01T00:00:00Z");
    await writeFile(file, "<p>OLD</p>");
    await utimes(file, timestamp, timestamp);
    const app = addLocalizedMiddleware(createApp());
    const before = await stat(file);
    expect((await request(app).get("/").expect(200)).text).toContain(
      ">OLD</p>"
    );

    await writeFile(replacement, "<p>NEW</p>");
    await utimes(replacement, timestamp, timestamp);
    await rename(replacement, file);
    const after = await stat(file);
    expect(after.size).toBe(before.size);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect((await request(app).get("/").expect(200)).text).toContain(
      ">NEW</p>"
    );
  });

  it.each(["selected", "fallback"] as const)(
    "invalidates responses after an equal-size %s catalog replacement",
    async (kind) => {
      const timestamp = new Date("2020-01-01T00:00:00Z");
      const english = join(catalogRoot, "en.json");
      const korean = join(catalogRoot, "ko.json");
      await writeFile(english, JSON.stringify({ shared: "OLD" }));
      await writeFile(korean, JSON.stringify({ home: { title: "OLD" } }));
      const file = kind === "selected" ? korean : english;
      await utimes(file, timestamp, timestamp);
      const app = addLocalizedMiddleware(createApp());
      const before = await stat(file);
      const first = await request(app).get("/?lang=ko").expect(200);
      expect(first.text).toContain(">OLD</h1>");
      expect(first.text).toContain(">OLD</p>");

      const replacement = join(catalogRoot, "replacement.json");
      await writeFile(
        replacement,
        kind === "selected"
          ? JSON.stringify({ home: { title: "NEW" } })
          : JSON.stringify({ shared: "NEW" })
      );
      await utimes(replacement, timestamp, timestamp);
      await rename(replacement, file);
      const after = await stat(file);
      expect(after.size).toBe(before.size);
      expect(after.mtimeMs).toBe(before.mtimeMs);
      const second = await request(app).get("/?lang=ko").expect(200);
      expect(second.text).toContain(
        kind === "selected" ? ">NEW</h1>" : ">NEW</p>"
      );
    }
  );
});

describe("localizedStatic behavior", () => {
  it("rejects misspelled and malformed options at construction", () => {
    const base = {
      root: siteRoot,
      locales: ["en"],
      defaultLocale: "en",
      catalog: jsonDirectory({ root: catalogRoot })
    };
    expect(() =>
      localizedStatic({ ...base, getAccountLocale: true } as never)
    ).toThrow("getAccountLocale");
    expect(() =>
      localizedStatic({ ...base, fallThrough: false } as never)
    ).toThrow("Unknown localizedStatic option");
    expect(() =>
      localizedStatic({
        ...base,
        detect: { order: ["headers"] }
      } as never)
    ).toThrow("detect.order");
    expect(() =>
      localizedStatic({
        ...base,
        cache: { maxEntires: 10 }
      } as never)
    ).toThrow("Unknown cache option");
    expect(() =>
      localizedStatic({
        ...base,
        locales: ["en-US", "en-us"],
        defaultLocale: "en-US"
      })
    ).toThrow("canonical duplicates");
    expect(() =>
      localizedStatic({
        ...base,
        locales: ["en_US"],
        defaultLocale: "en_US"
      })
    ).toThrow("BCP 47");
    expect(() =>
      localizedStatic({
        ...base,
        translatableAttributes: ["background"]
      })
    ).toThrow("Invalid data-i18n-attr");
    expect(() =>
      localizedStatic({
        ...base,
        persistCookie: {
          name: "locale",
          maxAgeSeconds: Number.MAX_VALUE
        }
      })
    ).toThrow("persistCookie");
    expect(() =>
      localizedStatic({
        ...base,
        cache: { maxEntries: 0 }
      })
    ).toThrow("positive integer");
    expect(() =>
      localizedStatic({
        ...base,
        cache: { ttlMs: -1 }
      })
    ).toThrow("non-negative");
    expect(() => localizedStatic({ ...base, maxHtmlBytes: 0 })).toThrow(
      "positive safe integer"
    );
    expect(() => localizedStatic({ ...base, maxBundles: 1.5 })).toThrow(
      "positive safe integer"
    );
    expect(() =>
      localizedStatic({
        ...base,
        persistCookie: {
          name: "locale",
          domain: "example.invalid"
        }
      } as never)
    ).toThrow("Unknown persistCookie option");
  });

  it("bounds HTML before reading and lets applications map the error to 413", async () => {
    const byteLength = (await stat(join(siteRoot, "index.html"))).size;
    const exact = express5();
    exact.use(
      localizedStatic({
        root: siteRoot,
        locales: ["en"],
        defaultLocale: "en",
        catalog: jsonDirectory({ root: catalogRoot }),
        maxHtmlBytes: byteLength
      })
    );
    await request(exact).get("/").expect(200);

    const limited = express5();
    limited.use(
      localizedStatic({
        root: siteRoot,
        locales: ["en"],
        defaultLocale: "en",
        catalog: jsonDirectory({ root: catalogRoot }),
        maxHtmlBytes: byteLength - 1
      })
    );
    limited.use(
      (
        error: unknown,
        _request: express5.Request,
        response: express5.Response,
        _next: express5.NextFunction
      ) => {
        if (error instanceof FileSizeLimitError) {
          response.status(413).json({
            code: error.code,
            kind: error.kind,
            byteLength: error.byteLength,
            limit: error.limit
          });
          return;
        }
        response.status(500).end();
      }
    );

    const response = await request(limited).get("/").expect(413);
    expect(response.body).toEqual({
      code: "ERR_FILE_SIZE_LIMIT",
      kind: "html",
      byteLength,
      limit: byteLength - 1
    });
  });

  it("bounds configured and page-declared bundle fan-out", async () => {
    await writeFile(
      join(siteRoot, "bundled.html"),
      `<html><head><meta name="i18n-bundles" content="home"></head></html>`
    );
    const app = express5();
    app.use(
      localizedStatic({
        root: siteRoot,
        locales: ["en"],
        defaultLocale: "en",
        catalog: jsonDirectory({ root: catalogRoot }),
        bundles: ["common"],
        maxBundles: 1
      })
    );
    app.use(
      (
        error: unknown,
        _request: express5.Request,
        response: express5.Response,
        _next: express5.NextFunction
      ) => {
        response
          .status(422)
          .send(error instanceof Error ? error.message : "Unknown error");
      }
    );

    const response = await request(app).get("/bundled.html").expect(422);
    expect(response.text).toContain("exceeds maxBundles 1");
  });

  it("lets the query override cookie and header detection", async () => {
    const response = await request(addLocalizedMiddleware(express5()))
      .get("/?lang=en")
      .set("Cookie", "locale=ko")
      .set("Accept-Language", "ko")
      .expect(200);

    expect(response.headers["content-language"]).toBe("en");
    expect(response.text).toContain(">Welcome</h1>");
  });

  it("serves directory indexes but falls through for assets", async () => {
    const app = addLocalizedMiddleware(express5());
    const docs = await request(app)
      .get("/docs/")
      .set("Accept-Language", "ko")
      .expect(200);
    expect(docs.text).toContain(">문서</h1>");

    const asset = await request(app).get("/app.js").expect(418);
    expect(asset.text).toBe("fallthrough");
  });

  it("ignores methods other than GET and HEAD", async () => {
    const response = await request(addLocalizedMiddleware(express5()))
      .post("/")
      .expect(418);
    expect(response.text).toBe("fallthrough");
  });

  it("honors disabled indexes and explicitly enabled dotfiles", async () => {
    await writeFile(
      join(siteRoot, ".hidden.html"),
      `<html><body><p data-i18n="home.title">Source</p></body></html>`
    );
    const app = express5();
    app.use(
      localizedStatic({
        root: siteRoot,
        locales: ["en"],
        defaultLocale: "en",
        catalog: jsonDirectory({ root: catalogRoot }),
        dotfiles: true,
        index: false
      })
    );
    app.use((_request, response) => {
      response.status(418).send("fallthrough");
    });

    await request(app).get("/").expect(418);
    const hidden = await request(app).get("/.hidden.html").expect(200);
    expect(hidden.text).toContain(">Welcome</p>");
  });

  it("supports HEAD without returning a response body", async () => {
    const response = await request(addLocalizedMiddleware(express5()))
      .head("/")
      .set("Accept-Language", "en")
      .expect(200);
    expect(response.text).toBeUndefined();
    expect(response.headers["content-type"]).toContain("text/html");
  });

  it("does not follow a symlink outside the configured root", async () => {
    const outside = await makeTemporaryDirectory("express-static-outside-");
    await writeFile(join(outside, "secret.html"), "<p>secret</p>");
    await symlink(join(outside, "secret.html"), join(siteRoot, "escape.html"));

    const response = await request(addLocalizedMiddleware(express5()))
      .get("/escape.html")
      .expect(418);
    expect(response.text).toBe("fallthrough");
  });

  it("hides dotfiles and malformed paths", async () => {
    await writeFile(join(siteRoot, ".hidden.html"), "<p>hidden</p>");
    const app = addLocalizedMiddleware(express5());

    await request(app).get("/.hidden.html").expect(418);
    await request(app).get("/%5C..%5Csecret.html").expect(418);
  });

  it("can terminate misses with a neutral 404", async () => {
    const app = express5();
    app.use(
      localizedStatic({
        root: siteRoot,
        locales: ["en"],
        defaultLocale: "en",
        catalog: jsonDirectory({ root: catalogRoot }),
        fallthrough: false
      })
    );

    const response = await request(app).get("/missing.html").expect(404);
    expect(response.text).toBe("Not Found");
  });

  it("passes catalog failures to Express error handling", async () => {
    await writeFile(join(catalogRoot, "en.json"), "{ broken");
    const app = express5();
    app.use(
      localizedStatic({
        root: siteRoot,
        locales: ["en"],
        defaultLocale: "en",
        catalog: jsonDirectory({ root: catalogRoot })
      })
    );
    app.use(
      (
        error: unknown,
        _request: express5.Request,
        response: express5.Response,
        _next: express5.NextFunction
      ) => {
        response.status(503).json({
          error: error instanceof Error ? error.name : "UnknownError"
        });
      }
    );

    const response = await request(app).get("/").expect(503);
    expect(response.body.error).toBe("SyntaxError");
  });

  it("loads page-declared bundles and lets later bundles override", async () => {
    await writeFile(
      join(siteRoot, "bundled.html"),
      `<html><head>
        <meta name="i18n-bundles" content="common,home">
      </head><body><h1 data-i18n="title">Source</h1></body></html>`
    );
    await mkdir(join(catalogRoot, "en"));
    await writeFile(
      join(catalogRoot, "en", "common.json"),
      JSON.stringify({ title: "Common" })
    );
    await writeFile(
      join(catalogRoot, "en", "home.json"),
      JSON.stringify({ title: "Home" })
    );

    const response = await request(addLocalizedMiddleware(express5()))
      .get("/bundled.html")
      .expect(200);
    expect(response.text).toContain(">Home</h1>");
  });

  it("falls back per key to the configured fallback locale", async () => {
    await writeFile(
      join(catalogRoot, "en.json"),
      JSON.stringify({
        site: { title: "Example" },
        home: { title: "Welcome" },
        shared: "Translated fallback",
        search: { placeholder: "Search", label: "Search site" }
      })
    );

    const response = await request(addLocalizedMiddleware(express5()))
      .get("/?lang=ko")
      .expect(200);
    expect(response.text).toContain(">Translated fallback</p>");
  });

  it("rejects unsafe page-declared bundle identifiers", async () => {
    await writeFile(
      join(siteRoot, "unsafe.html"),
      `<html><head><meta name="i18n-bundles" content="../private"></head>
      <body>Source</body></html>`
    );
    const app = express5();
    app.use(
      localizedStatic({
        root: siteRoot,
        locales: ["en"],
        defaultLocale: "en",
        catalog: jsonDirectory({ root: catalogRoot })
      })
    );
    app.use(
      (
        error: unknown,
        _request: express5.Request,
        response: express5.Response,
        _next: express5.NextFunction
      ) => {
        response
          .status(400)
          .send(error instanceof Error ? error.message : "Unknown error");
      }
    );

    const response = await request(app).get("/unsafe.html").expect(400);
    expect(response.text).toContain("Page bundles");
  });

  it("appends Vary and Set-Cookie instead of overwriting headers", async () => {
    const app = express5();
    app.use((_request, response, next) => {
      response.vary("Origin");
      response.append("Set-Cookie", "session=kept; Path=/; HttpOnly");
      next();
    });
    const middleware = localizedStatic({
      root: siteRoot,
      locales: ["en", "ko"],
      defaultLocale: "en",
      catalog: jsonDirectory({ root: catalogRoot }),
      persistCookie: { name: "preferred-locale", maxAgeSeconds: 3600 }
    });
    app.use(middleware);

    const response = await request(app).get("/?lang=ko").expect(200);
    expect(response.headers.vary).toContain("Origin");
    expect(response.headers.vary).toContain("Cookie");
    expect(response.headers["set-cookie"]).toEqual(
      expect.arrayContaining([
        expect.stringContaining("session=kept"),
        expect.stringContaining("preferred-locale=ko")
      ])
    );
  });

  it("clears bounded response and catalog caches on demand", async () => {
    let greeting = "First";
    const catalog = {
      async load() {
        return { messages: { home: { title: greeting } }, version: "fixed" };
      },
      clearCache: vi.fn()
    };
    const middleware = localizedStatic({
      root: siteRoot,
      locales: ["en"],
      defaultLocale: "en",
      catalog,
      cache: { maxEntries: 2 }
    });
    const app = express5().use(middleware);

    expect((await request(app).get("/")).text).toContain(">First</h1>");
    greeting = "Second";
    expect((await request(app).get("/")).text).toContain(">First</h1>");
    middleware.clearCache();
    expect((await request(app).get("/")).text).toContain(">Second</h1>");
    expect(catalog.clearCache).toHaveBeenCalledOnce();
  });

  it("reloads unversioned catalogs when response caching is disabled", async () => {
    let greeting = "First";
    const catalog = {
      async load() {
        return { messages: { home: { title: greeting } } };
      }
    };
    const app = express5().use(
      localizedStatic({
        root: siteRoot,
        locales: ["en"],
        defaultLocale: "en",
        catalog,
        cache: false
      })
    );

    expect((await request(app).get("/")).text).toContain(">First</h1>");
    greeting = "Second";
    expect((await request(app).get("/")).text).toContain(">Second</h1>");
  });

  it("keeps concurrent locale responses isolated", async () => {
    const app = addLocalizedMiddleware(express5());
    const [english, korean] = await Promise.all([
      request(app).get("/?lang=en"),
      request(app).get("/?lang=ko")
    ]);

    expect(english.text).toContain(">Welcome</h1>");
    expect(korean.text).toContain(">환영합니다</h1>");
  });

  it("isolates cached output by real path, locale, and ordered bundles", async () => {
    await writeFile(
      join(siteRoot, "common.html"),
      `<html><head><meta name="i18n-bundles" content="common"></head>
      <body><h1 data-i18n="title">Source</h1></body></html>`
    );
    await writeFile(
      join(siteRoot, "home.html"),
      `<html><head><meta name="i18n-bundles" content="common,home"></head>
      <body><h1 data-i18n="title">Source</h1></body></html>`
    );
    const catalog = {
      async load(locale: string, bundles: readonly string[] = []) {
        return {
          messages: {
            title: `${locale}:${bundles.join(">")}`
          },
          version: "same-provider-version"
        };
      }
    };
    const app = express5().use(
      localizedStatic({
        root: siteRoot,
        locales: ["en", "ko"],
        defaultLocale: "en",
        catalog
      })
    );

    const common = await request(app).get("/common.html?lang=en");
    const home = await request(app).get("/home.html?lang=en");
    const korean = await request(app).get("/home.html?lang=ko");
    expect(common.text).toContain(">en:common</h1>");
    expect(home.text).toContain(">en:common&gt;home</h1>");
    expect(korean.text).toContain(">ko:common&gt;home</h1>");
  });
});
