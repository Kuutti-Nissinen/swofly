
const HTML_HEADERS = {
  "User-Agent": "Swofly/1.0 (+https://swofly.com)"
};

function escapeMarkdown(value) {
  return value.replace(/([\\`*_{}[\]()#+.!|>-])/g, "\\$1");
}

function cleanText(value) {
  return value
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) =>
      String.fromCodePoint(Number(n))
    )
    .replace(/&#x([0-9a-f]+);/gi, (_, n) =>
      String.fromCodePoint(parseInt(n, 16))
    )
    .replace(/\s+/g, " ")
    .trim();
}

function htmlToMarkdown(html, baseUrl) {
  let text = html;

  text = text.replace(
    /<(script|style|noscript|svg|iframe|nav|footer|header|aside|form|button)[^>]*>[\s\S]*?<\/\1>/gi,
    ""
  );

  text = text.replace(/<!--[\s\S]*?-->/g, "");

  text = text.replace(/<br\s*\/?>/gi, "\n");
  text = text.replace(/<\/(p|div|section|article)>/gi, "\n\n");

  text = text.replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, "\n# $1\n\n");
  text = text.replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, "\n## $1\n\n");
  text = text.replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, "\n### $1\n\n");

  text = text.replace(/<li[^>]*>/gi, "\n- ");
  text = text.replace(/<\/li>/gi, "\n");

  text = text.replace(
    /<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
    (_, href, label) => {
      try {
        const url = new URL(href, baseUrl).href;
        return `[${label}](${url})`;
      } catch {
        return label;
      }
    }
  );

  text = text.replace(/<(strong|b)[^>]*>([\s\S]*?)<\/\1>/gi, "**$2**");
  text = text.replace(/<(em|i)[^>]*>([\s\S]*?)<\/\1>/gi, "*$2*");

  text = text.replace(/<[^>]+>/g, "");

  text = cleanText(text);

  return text
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n\s*\n/g, "\n\n")
    .trim();
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*"
    }
  });
}

function isSafeUrl(url) {
  if (!["http:", "https:"].includes(url.protocol)) return false;

  const host = url.hostname.toLowerCase();

  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host === "metadata.google.internal" ||
    /^\d+\.\d+\.\d+\.\d+$/.test(host) ||
    host.includes(":")
  ) return false;

  return true;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type"
        }
      });
    }

    if (url.pathname === "/api/health") {
      return json({
        status: "ok",
        service: "swofly",
        version: "1.0.0"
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
        const response = await fetch(targetUrl.href, {
          headers: HTML_HEADERS,
          redirect: "manual",
          signal: AbortSignal.timeout(8000)
        });

        if (!response.ok) {
          return json({
            error: "Could not retrieve webpage",
            status: response.status
          }, 502);
        }

        const contentType = response.headers.get("content-type") || "";

        if (!contentType.includes("text/html")) {
          return json({ error: "Only HTML pages are supported" }, 415);
        }

        const html = await response.text();

        if (html.length > 1_000_000) {
          return json({ error: "Page is too large" }, 413);
        }

        const markdown = htmlToMarkdown(html, targetUrl.href);

        return new Response(markdown, {
          headers: {
            "Content-Type": "text/markdown; charset=utf-8",
            "Access-Control-Allow-Origin": "*",
            "Cache-Control": "public, max-age=300"
          }
        });

      } catch {
        return json({
          error: "Unable to process webpage"
        }, 502);
      }
    }

    return env.ASSETS.fetch(request);
  }
};
