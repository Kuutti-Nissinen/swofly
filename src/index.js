
import { parseHTML } from "linkedom";
import { Defuddle } from "defuddle/node";

const VERSION = "2.0.0";
const MAX_HTML_SIZE = 1_000_000;
const MAX_OUTPUT_SIZE = 500_000;
const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 8000;

const HTML_HEADERS = {
  "User-Agent": "Swofly/2.0 (+https://swofly.com)",
  "Accept": "text/html,application/xhtml+xml;q=0.9",
  "Accept-Language": "en-US,en;q=0.8"
};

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
    host.startsWith("[") ||
    host.includes(":")
  ) {
    return false;
  }

  return true;
}

async function fetchPage(initialUrl) {
  let currentUrl = new URL(initialUrl);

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

    const length = Number(
      response.headers.get("content-length") || 0
    );

    if (length > MAX_HTML_SIZE) {
      await response.body?.cancel();
      throw new Error("PAGE_TOO_LARGE");
    }

    if (!response.body) {
      throw new Error("EMPTY_RESPONSE");
    }

    const reader = response.body.getReader();
    const chunks = [];
    let totalSize = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();

        if (done) break;

        totalSize += value.byteLength;

        if (totalSize > MAX_HTML_SIZE) {
          await reader.cancel();
          throw new Error("PAGE_TOO_LARGE");
        }

        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }

    const htmlBytes = new Uint8Array(totalSize);
    let offset = 0;

    for (const chunk of chunks) {
      htmlBytes.set(chunk, offset);
      offset += chunk.byteLength;
    }

    const html = new TextDecoder("utf-8").decode(htmlBytes);

    return {
      html,
      finalUrl: currentUrl.href
    };
  }

  throw new Error("TOO_MANY_REDIRECTS");
}

async function convertPage(targetUrl) {
  const { html, finalUrl } = await fetchPage(targetUrl);

  const { document } = parseHTML(html);

  const result = await Defuddle(
    document,
    finalUrl,
    {
      markdown: true,
      useAsync: false,
      removeExactSelectors: true,
      removePartialSelectors: true,
      removeHiddenElements: true,
      removeLowScoring: true,
      removeSmallImages: true,
      standardize: true
    }
  );

  const markdown = (result.content || "").trim();

  if (!markdown) {
    throw new Error("NO_CONTENT");
  }

  if (markdown.length > MAX_OUTPUT_SIZE) {
    throw new Error("OUTPUT_TOO_LARGE");
  }

  return {
    url: finalUrl,
    title: result.title || "",
    description: result.description || "",
    author: result.author || "",
    site: result.site || "",
    published: result.published || "",
    language: result.language || "",
    wordCount: result.wordCount || 0,
    markdown
  };
}

function errorResponse(error) {
  const messages = {
    URL_NOT_ALLOWED: ["URL is not allowed", 403],
    TOO_MANY_REDIRECTS: ["Too many redirects", 502],
    FETCH_FAILED: ["Could not retrieve webpage", 502],
    INVALID_CONTENT_TYPE: ["Only HTML pages are supported", 415],
    PAGE_TOO_LARGE: ["Webpage exceeds size limit", 413],
    EMPTY_RESPONSE: ["Empty webpage response", 502],
    NO_CONTENT: ["No readable content found", 422],
    OUTPUT_TOO_LARGE: ["Markdown output exceeds size limit", 413]
  };

  const [message, status] =
    messages[error.message] || [
      "Unable to process webpage",
      502
    ];

  return json({ error: message }, status);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    };

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders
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
        return json(
          { error: "Method not allowed" },
          405
        );
      }

      const target = url.searchParams.get("url");

      if (!target || target.length > 2048) {
        return json(
          { error: "A valid URL is required" },
          400
        );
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
            ...corsHeaders,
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
