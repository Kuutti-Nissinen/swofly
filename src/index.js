
import { parseHTML } from "linkedom";
import { Defuddle } from "defuddle/node";
import TurndownService from "turndown";
import { gfm } from "@joplin/turndown-plugin-gfm";

const VERSION = "2.3.0";
const MAX_HTML_SIZE = 1_000_000;
const MAX_OUTPUT_SIZE = 500_000;
const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 10000;

const HTML_HEADERS = {
  "User-Agent": "Swofly/2.3 (+https://swofly.com)",
  "Accept": "text/html,application/xhtml+xml",
  "Accept-Language": "en-US,en;q=0.8"
};

const turndown = new TurndownService({
  headingStyle: "atx",
  codeBlockStyle: "fenced",
  bulletListMarker: "-",
  emDelimiter: "*",
  strongDelimiter: "**",
  linkStyle: "inlined"
});

turndown.use(gfm);

// Preserve image alternative text and absolute URLs.
turndown.addRule("images", {
  filter: "img",
  replacement(content, node) {
    const src = node.getAttribute("src");
    const alt = node.getAttribute("alt") || "";

    if (!src) return "";

    return `![${alt}](${src})`;
  }
});

// Preserve code language identifiers.
turndown.addRule("fencedCode", {
  filter(node) {
    return (
      node.nodeName === "PRE" &&
      node.querySelector("code")
    );
  },
  replacement(content, node) {
    const code = node.querySelector("code");
    const classes = code?.getAttribute("class") || "";

    const match = classes.match(
      /(?:language-|lang-)([\w+-]+)/
    );

    const language = match ? match[1] : "";

    const value = code?.textContent || node.textContent || "";

    return `\n\n\`\`\`${language}\n${value.trimEnd()}\n\`\`\`\n\n`;
  }
});

// Keep footnote links readable.
turndown.addRule("footnoteLinks", {
  filter(node) {
    return (
      node.nodeName === "A" &&
      node.getAttribute("href")?.startsWith("#fn:")
    );
  },
  replacement(content) {
    return `[${content.trim()}](#footnote)`;
  }
});

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    }
  });
}

function isSafeUrl(url) {
  if (!["http:", "https:"].includes(url.protocol)) {
    return false;
  }

  if (url.username || url.password) {
    return false;
  }

  if (url.port && !["80", "443"].includes(url.port)) {
    return false;
  }

  const host = url.hostname.toLowerCase();

  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".test") ||
    host === "metadata.google.internal" ||
    host === "swofly.com" ||
    host.endsWith(".swofly.com") ||
    host.endsWith(".workers.dev") ||
    /^\d+\.\d+\.\d+\.\d+$/.test(host) ||
    host.includes(":")
  ) {
    return false;
  }

  return true;
}

async function fetchPage(target) {
  let currentUrl = new URL(target);

  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    if (!isSafeUrl(currentUrl)) {
      throw new Error("URL_NOT_ALLOWED");
    }

    const response = await fetch(currentUrl.href, {
      method: "GET",
      headers: HTML_HEADERS,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");

      await response.body?.cancel();

      if (!location || i === MAX_REDIRECTS) {
        throw new Error("TOO_MANY_REDIRECTS");
      }

      currentUrl = new URL(location, currentUrl);
      continue;
    }

    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("FETCH_FAILED");
    }

    const contentType =
      response.headers.get("content-type") || "";

    if (
      !contentType.includes("text/html") &&
      !contentType.includes("application/xhtml+xml")
    ) {
      await response.body?.cancel();
      throw new Error("INVALID_CONTENT_TYPE");
    }

    const reader = response.body?.getReader();

    if (!reader) {
      throw new Error("EMPTY_RESPONSE");
    }

    const chunks = [];
    let total = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();

        if (done) break;

        total += value.byteLength;

        if (total > MAX_HTML_SIZE) {
          await reader.cancel();
          throw new Error("PAGE_TOO_LARGE");
        }

        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }

    const bytes = new Uint8Array(total);
    let offset = 0;

    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }

    return {
      html: new TextDecoder().decode(bytes),
      finalUrl: currentUrl.href
    };
  }

  throw new Error("TOO_MANY_REDIRECTS");
}

async function convertPage(target) {
  const { html, finalUrl } = await fetchPage(target);

  const { document } = parseHTML(html);

  const extracted = await Defuddle(
    document,
    finalUrl,
    {
      markdown: false,
      useAsync: false,
      removeHiddenElements: true,
      removeLowScoring: true,
      removeSmallImages: false,
      standardize: true
    }
  );

  const content = extracted.content || "";

  if (!content.trim()) {
    throw new Error("NO_CONTENT");
  }

  const { document: contentDocument } = parseHTML(
    `<html><body>${content}</body></html>`
  );

  const markdown = turndown
    .turndown(contentDocument.body)
    .trim();

  if (!markdown) {
    throw new Error("NO_CONTENT");
  }

  if (markdown.length > MAX_OUTPUT_SIZE) {
    throw new Error("OUTPUT_TOO_LARGE");
  }

  return {
    url: finalUrl,
    title: extracted.title || "",
    description: extracted.description || "",
    author: extracted.author || "",
    site: extracted.site || "",
    published: extracted.published || "",
    language: extracted.language || "",
    wordCount: markdown.split(/\s+/).length,
    markdown
  };
}

function errorResponse(error) {
  const errors = {
    URL_NOT_ALLOWED: ["URL is not allowed", 403],
    TOO_MANY_REDIRECTS: ["Too many redirects", 502],
    FETCH_FAILED: ["Could not retrieve webpage", 502],
    INVALID_CONTENT_TYPE: ["Only HTML pages are supported", 415],
    PAGE_TOO_LARGE: ["Webpage exceeds size limit", 413],
    EMPTY_RESPONSE: ["Empty webpage response", 502],
    NO_CONTENT: ["No readable content found", 422],
    OUTPUT_TOO_LARGE: ["Markdown output exceeds size limit", 413]
  };

  const [message, status] = errors[error.message] ||
    ["Unable to process webpage", 502];

  return json({ error: message }, status);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    };

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: cors
      });
    }

    if (url.pathname === "/api/health") {
      return json({
        status: "ok",
        service: "swofly",
        version: VERSION
      });
    }

    if (url.pathname === "/api/convert") {
      if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405);
      }

      const target = url.searchParams.get("url");

      if (!target || target.length > 2048) {
        return json({ error: "A valid URL is required" }, 400);
      }

      let targetUrl;

      try {
        targetUrl = new URL(target);
      } catch {
        return json({ error: "Invalid URL" }, 400);
      }

      if (!isSafeUrl(targetUrl)) {
        return json({ error: "URL not allowed" }, 403);
      }

      try {
        const result = await convertPage(targetUrl.href);

        if (url.searchParams.get("format") === "json") {
          return json(result);
        }

        return new Response(result.markdown, {
          headers: {
            ...cors,
            "Content-Type": "text/markdown; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff"
          }
        });
      } catch (error) {
        return errorResponse(error);
      }
    }

    return env.ASSETS.fetch(request);
  }
};
