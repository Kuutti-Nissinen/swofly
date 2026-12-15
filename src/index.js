
import { parseHTML } from "linkedom";
import { Defuddle } from "defuddle/node";
import TurndownService from "turndown";
import { gfm } from "@joplin/turndown-plugin-gfm";

const VERSION = "2.1.0";
const MAX_HTML_SIZE = 1_000_000;
const MAX_OUTPUT_SIZE = 500_000;
const TIMEOUT_MS = 8000;

const HTML_HEADERS = {
  "User-Agent": "Swofly/2.1 (+https://swofly.com)",
  "Accept": "text/html,application/xhtml+xml"
};

const turndown = new TurndownService({
  headingStyle: "atx",
  codeBlockStyle: "fenced",
  bulletListMarker: "-",
  emDelimiter: "*",
  strongDelimiter: "**"
});

turndown.use(gfm);

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "no-store"
    }
  });
}

function isSafeUrl(url) {
  if (!["http:", "https:"].includes(url.protocol)) return false;
  if (url.username || url.password) return false;

  const host = url.hostname.toLowerCase();

  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "swofly.com" ||
    host.endsWith(".swofly.com") ||
    host.endsWith(".workers.dev") ||
    /^\d+\.\d+\.\d+\.\d+$/.test(host) ||
    host.includes(":")
  ) return false;

  return true;
}

async function fetchPage(target) {
  const response = await fetch(target, {
    headers: HTML_HEADERS,
    redirect: "follow",
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });

  if (!response.ok) {
    throw new Error(`FETCH_${response.status}`);
  }

  const type = response.headers.get("content-type") || "";

  if (!type.includes("text/html") &&
      !type.includes("application/xhtml+xml")) {
    throw new Error("INVALID_CONTENT_TYPE");
  }

  const reader = response.body.getReader();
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
    offset += chunk.length;
  }

  return {
    html: new TextDecoder().decode(bytes),
    finalUrl: response.url || target
  };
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
      removeSmallImages: true,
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

  const markdown = turndown.turndown(
    contentDocument.body
  ).trim();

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
  const message = error.message || "";

  if (message.startsWith("FETCH_")) {
    return json({
      error: "Could not retrieve webpage",
      upstreamStatus: Number(message.slice(6))
    }, 502);
  }

  const errors = {
    INVALID_CONTENT_TYPE: ["Only HTML pages are supported", 415],
    PAGE_TOO_LARGE: ["Webpage exceeds size limit", 413],
    NO_CONTENT: ["No readable content found", 422],
    OUTPUT_TOO_LARGE: ["Markdown output exceeds size limit", 413
    ]
  };

  const [description, status] = errors[message] ||
    ["Unable to process webpage", 502];

  return json({ error: description }, status);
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
            "Cache-Control": "no-store"
          }
        });
      } catch (error) {
        return errorResponse(error);
      }
    }

    return env.ASSETS.fetch(request);
  }
};
