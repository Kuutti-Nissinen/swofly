import { Hono } from "hono";

interface Env {
  ASSETS: Fetcher;
  TRANSFER_COORDINATOR: DurableObjectNamespace;
  RATE_LIMITER: DurableObjectNamespace;
  APP_URL?: string;
  RATE_LIMIT_HMAC_SECRET?: string;
  DEFAULT_TTL_SECONDS?: string;
  MAX_FILE_SIZE_BYTES?: string;
}

interface StoredFileMeta {
  name: string;
  size: number;
  mimeType: string;
}

interface StoredTransfer {
  code: string;
  text: string;
  hasFile: boolean;
  fileMeta?: StoredFileMeta;
  expiresAt: number;
  oneTime: boolean;
}

type RateLimitRoute = "create" | "lookup" | "download";

interface RateLimitConfig {
  limit: number;
  windowSeconds: number;
}

interface RateLimitRequest extends RateLimitConfig {
  expiresAt: number;
}

const app = new Hono<{ Bindings: Env }>();

const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_BODY_LENGTH = 10;

const MAX_TEXT_CHARS = 100_000;
const MAX_TEXT_BYTES = 100_000;
const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_TTL_SECONDS = 600;
const MAX_REQUEST_BYTES = DEFAULT_MAX_FILE_BYTES + MAX_TEXT_BYTES + 64 * 1024;

const ALLOWED_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "pdf",
  "txt",
  "csv",
  "zip",
]);

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "webp", "gif"]);

const MIME_BY_EXTENSION: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  pdf: "application/pdf",
  txt: "text/plain; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  zip: "application/zip",
};

const RATE_LIMITS: Record<RateLimitRoute, RateLimitConfig> = {
  create: { limit: 15, windowSeconds: 60 },
  lookup: { limit: 60, windowSeconds: 60 },
  download: { limit: 30, windowSeconds: 60 },
};

function generateCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(CODE_BODY_LENGTH));
  let code = "SWF";

  for (const byte of bytes) {
    code += CODE_CHARS[byte & 0x1f];
  }

  return code;
}

function isValidCode(code: string): boolean {
  return new RegExp(`^SWF[${CODE_CHARS}]{${CODE_BODY_LENGTH}}$`).test(code);
}

function getTTLSeconds(env: Env): number {
  if (!env.DEFAULT_TTL_SECONDS) return DEFAULT_TTL_SECONDS;

  const value = Number(env.DEFAULT_TTL_SECONDS);
  return Number.isInteger(value) && value >= 60 && value <= 3600
    ? value
    : DEFAULT_TTL_SECONDS;
}

function getMaxFileBytes(env: Env): number {
  if (!env.MAX_FILE_SIZE_BYTES) return DEFAULT_MAX_FILE_BYTES;

  const value = Number(env.MAX_FILE_SIZE_BYTES);
  return Number.isInteger(value) &&
    value >= 1024 &&
    value <= DEFAULT_MAX_FILE_BYTES
    ? value
    : DEFAULT_MAX_FILE_BYTES;
}

function getCanonicalOrigin(env: Env, requestUrl?: string): string {
  if (env.APP_URL) {
    const url = new URL(env.APP_URL);
    const isLocalhost =
      url.hostname === "localhost" || url.hostname === "127.0.0.1";

    if (
      (url.protocol !== "https:" && !(url.protocol === "http:" && isLocalhost)) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      throw new Error("Invalid APP_URL");
    }

    return url.origin;
  }

  if (requestUrl) {
    return new URL(requestUrl).origin;
  }

  throw new Error("APP_URL must be configured");
}

function getSafeFileName(rawName: string): string {
  const cleaned = rawName
    .replace(/[/\\]/g, "_")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .slice(0, 120);

  return cleaned || "download";
}

function getExtension(fileName: string): string {
  return fileName.split(".").pop()?.toLowerCase() ?? "";
}

function detectImageFormat(bytes: Uint8Array): string | null {
  const startsWith = (...signature: number[]) =>
    bytes.length >= signature.length &&
    signature.every((byte, index) => bytes[index] === byte);

  if (startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) {
    return "png";
  }
  if (startsWith(0xff, 0xd8, 0xff)) {
    return "jpg";
  }
  if (bytes.length >= 6) {
    const header = String.fromCharCode(...bytes.slice(0, 6));
    if (header === "GIF87a" || header === "GIF89a") return "gif";
  }
  if (
    bytes.length >= 12 &&
    String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" &&
    String.fromCharCode(...bytes.slice(8, 12)) === "WEBP"
  ) {
    return "webp";
  }

  return null;
}

function resolveValidatedMimeType(
  bytes: Uint8Array,
  ext: string
): string | null {
  if (!ALLOWED_EXTENSIONS.has(ext)) return null;

  if (IMAGE_EXTENSIONS.has(ext)) {
    const detectedImage = detectImageFormat(bytes);
    if (!detectedImage) return null;
    return MIME_BY_EXTENSION[detectedImage] ?? null;
  }

  const startsWith = (...signature: number[]) =>
    bytes.length >= signature.length &&
    signature.every((byte, index) => bytes[index] === byte);

  switch (ext) {
    case "pdf":
      return bytes.length >= 5 &&
        String.fromCharCode(...bytes.slice(0, 5)) === "%PDF-"
        ? MIME_BY_EXTENSION.pdf
        : null;

    case "zip":
      return startsWith(0x50, 0x4b, 0x03, 0x04) ||
        startsWith(0x50, 0x4b, 0x05, 0x06) ||
        startsWith(0x50, 0x4b, 0x07, 0x08)
        ? MIME_BY_EXTENSION.zip
        : null;

    case "txt":
    case "csv":
      return !bytes.includes(0) ? MIME_BY_EXTENSION[ext] : null;

    default:
      return null;
  }
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";

  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }

  return btoa(binary);
}

function errorJson(message: string, status: number): Response {
  return Response.json(
    { error: message },
    {
      status,
      headers: {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      },
    }
  );
}

function normalizeCode(code: string): string {
  return code.trim().toUpperCase();
}

function isMultipartContentType(value: string): boolean {
  return /^multipart\/form-data\s*;\s*boundary=(?:"[^"]+"|[^;\s]+)\s*(?:;.*)?$/i.test(
    value
  );
}

function validateFormFields(form: FormData): string | null {
  const allowed = new Set(["text", "file", "oneTime"]);
  const counts = new Map<string, number>();

  for (const [name] of form.entries()) {
    if (!allowed.has(name)) return `Unexpected form field: ${name}`;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }

  if ((counts.get("text") ?? 0) > 1) return "At most one text field is allowed.";
  if ((counts.get("file") ?? 0) > 1) return "At most one file is allowed.";
  if ((counts.get("oneTime") ?? 0) > 1) {
    return "At most one oneTime field is allowed.";
  }

  if (form.has("text") && typeof form.get("text") !== "string") {
    return "Invalid text field.";
  }
  if (form.has("oneTime") && typeof form.get("oneTime") !== "string") {
    return "Invalid oneTime field.";
  }

  const file = form.get("file");
  if (file !== null && !(file instanceof File)) return "Invalid file field.";

  return null;
}

function isValidRateLimitRequest(value: unknown): value is RateLimitRequest {
  if (!value || typeof value !== "object") return false;

  const config = value as Record<string, unknown>;
  const now = Date.now();

  return (
    Number.isInteger(config.limit) &&
    Number(config.limit) >= 1 &&
    Number(config.limit) <= 1000 &&
    Number.isInteger(config.windowSeconds) &&
    Number(config.windowSeconds) >= 1 &&
    Number(config.windowSeconds) <= 3600 &&
    Number.isSafeInteger(config.expiresAt) &&
    Number(config.expiresAt) > now &&
    Number(config.expiresAt) <= now + 3600 * 1000
  );
}

async function hmacHex(secret: string, value: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(value)
  );

  return Array.from(new Uint8Array(signature))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function enforceRateLimit(
  env: Env,
  request: Request,
  route: RateLimitRoute
): Promise<boolean> {
  const ip = request.headers.get("CF-Connecting-IP") ?? "127.0.0.1";
  const secret = env.RATE_LIMIT_HMAC_SECRET;

  if (!secret || new TextEncoder().encode(secret).byteLength < 32) {
    throw new Error("Rate-limit secret is unavailable");
  }

  const config = RATE_LIMITS[route];
  const now = Date.now();
  const windowMs = config.windowSeconds * 1000;
  const windowId = Math.floor(now / windowMs);
  const expiresAt = (windowId + 1) * windowMs;
  const ipToken = await hmacHex(secret, ip);

  const id = env.RATE_LIMITER.idFromName(`${route}:${windowId}:${ipToken}`);
  const stub = env.RATE_LIMITER.get(id);

  const response = await stub.fetch("https://ratelimiter/check", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...config, expiresAt }),
  });

  return response.status === 200;
}

async function getCoordinatorStub(
  env: Env,
  code: string
): Promise<DurableObjectStub> {
  return env.TRANSFER_COORDINATOR.get(
    env.TRANSFER_COORDINATOR.idFromName(code)
  );
}

app.use("/api/*", async (c, next) => {
  await next();
  c.header("Cache-Control", "no-store");
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "no-referrer");
});

app.get("/api/health", (c) =>
  c.json({
    status: "ok",
    service: "Swofly",
    version: "0.7.0",
    maxFileBytes: getMaxFileBytes(c.env),
  })
);

app.post("/api/transfers", async (c) => {
  try {
    if (!(await enforceRateLimit(c.env, c.req.raw, "create"))) {
      return errorJson("Too many requests. Try again later.", 429);
    }
  } catch {
    return errorJson("Rate limiter unavailable.", 503);
  }

  const contentLength = c.req.header("content-length");
  if (contentLength !== undefined) {
    const size = Number(contentLength);
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_REQUEST_BYTES) {
      return errorJson("Request body is too large.", 413);
    }
  }

  const contentType = c.req.header("content-type") ?? "";
  if (!isMultipartContentType(contentType)) {
    return errorJson("Expected valid multipart form data.", 400);
  }

  let form: FormData;
  try {
    form = await c.req.raw.formData();
  } catch {
    return errorJson("Invalid multipart form data.", 400);
  }

  const fieldError = validateFormFields(form);
  if (fieldError) return errorJson(fieldError, 400);

  const text = (form.get("text") as string | null) ?? "";
  const oneTimeValue = form.get("oneTime");
  const oneTime =
    oneTimeValue === null ? false : (oneTimeValue as string) === "true";

  if (
    oneTimeValue !== null &&
    oneTimeValue !== "true" &&
    oneTimeValue !== "false"
  ) {
    return errorJson("oneTime must be true or false.", 400);
  }

  const fileEntry = form.get("file");
  const file =
    fileEntry instanceof File && fileEntry.size > 0 ? fileEntry : null;

  if (!text.trim() && !file) {
    return errorJson("Enter text or select a file.", 400);
  }

  if (
    text.length > MAX_TEXT_CHARS ||
    new TextEncoder().encode(text).byteLength > MAX_TEXT_BYTES
  ) {
    return errorJson("Text is too large. Maximum is 100 KB.", 413);
  }

  let fileMeta: StoredFileMeta | undefined;
  let fileBuffer: ArrayBuffer | undefined;

  if (file) {
    if (file.size > getMaxFileBytes(c.env)) {
      return errorJson("File exceeds the maximum size limit.", 413);
    }

    const ext = getExtension(file.name);
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      return errorJson("Unsupported file type.", 400);
    }

    fileBuffer = await file.arrayBuffer();
    const validatedMimeType = resolveValidatedMimeType(
      new Uint8Array(fileBuffer),
      ext
    );

    if (!validatedMimeType) {
      return errorJson(
        "File content is invalid or does not match supported formats.",
        400
      );
    }

    fileMeta = {
      name: getSafeFileName(file.name),
      size: file.size,
      mimeType: validatedMimeType,
    };
  }

  let origin: string;
  try {
    origin = getCanonicalOrigin(c.env, c.req.url);
  } catch {
    return errorJson("Service URL is not configured correctly.", 500);
  }

  const expiresAt = Date.now() + getTTLSeconds(c.env) * 1000;

  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateCode();
    const metadata: StoredTransfer = {
      code,
      text: text.trim() ? text : "",
      hasFile: Boolean(file && fileBuffer),
      fileMeta,
      expiresAt,
      oneTime,
    };

    try {
      const stub = await getCoordinatorStub(c.env, code);
      const data = new FormData();
      data.append("meta", JSON.stringify(metadata));

      if (fileBuffer && fileMeta) {
        data.append(
          "file",
          new File([fileBuffer], fileMeta.name, { type: fileMeta.mimeType })
        );
      }

      const response = await stub.fetch(
        `https://coordinator/create/${encodeURIComponent(code)}`,
        { method: "POST", body: data }
      );

      if (response.status === 409) continue;
      if (!response.ok) return errorJson("Could not create transfer.", 500);

      return c.json(
        {
          code,
          shareUrl: `${origin}/?code=${encodeURIComponent(code)}`,
          expiresAt: new Date(expiresAt).toISOString(),
          oneTime,
        },
        201
      );
    } catch {
      return errorJson("Storage error while creating transfer.", 500);
    }
  }

  return errorJson("Could not generate a unique code. Try again.", 503);
});

app.get("/api/transfers/:code", async (c) => {
  try {
    if (!(await enforceRateLimit(c.env, c.req.raw, "lookup"))) {
      return errorJson("Too many requests. Try again later.", 429);
    }
  } catch {
    return errorJson("Rate limiter unavailable.", 503);
  }

  const code = normalizeCode(c.req.param("code"));
  if (!isValidCode(code)) return errorJson("Transfer not found.", 404);

  try {
    const stub = await getCoordinatorStub(c.env, code);
    const response = await stub.fetch("https://coordinator/get");

    if (response.status === 404) {
      return errorJson("Transfer not found.", 404);
    }
    if (response.status === 410) {
      return errorJson("This transfer has expired or was already opened.", 410);
    }
    if (response.status === 409) {
      return errorJson("Transfer is already being consumed.", 409);
    }
    if (!response.ok) return errorJson("Retrieval failed.", 500);

    const result = (await response.json()) as {
      transfer: StoredTransfer;
      fileBase64?: string;
    };

    const transfer = result.transfer;
    const origin = getCanonicalOrigin(c.env, c.req.url);

    return c.json({
      code: transfer.code,
      text: transfer.text,
      fileMeta: transfer.fileMeta,
      downloadUrl:
        transfer.hasFile && !transfer.oneTime
          ? `${origin}/api/transfers/${encodeURIComponent(transfer.code)}/file`
          : undefined,
      fileBase64: result.fileBase64,
      expiresAt: new Date(transfer.expiresAt).toISOString(),
      oneTime: transfer.oneTime,
    });
  } catch {
    return errorJson("Could not retrieve transfer.", 500);
  }
});

app.get("/api/transfers/:code/file", async (c) => {
  try {
    if (!(await enforceRateLimit(c.env, c.req.raw, "download"))) {
      return errorJson("Too many requests. Try again later.", 429);
    }
  } catch {
    return errorJson("Rate limiter unavailable.", 503);
  }

  const code = normalizeCode(c.req.param("code"));
  if (!isValidCode(code)) return errorJson("File not found.", 404);

  try {
    const stub = await getCoordinatorStub(c.env, code);
    const response = await stub.fetch("https://coordinator/file");

    if (response.status === 404) {
      return errorJson("File not found.", 404);
    }
    if (response.status === 410) {
      return errorJson("File has expired or was already downloaded.", 410);
    }
    if (!response.ok) return errorJson("Could not download file.", 500);

    return new Response(response.body, {
      status: 200,
      headers: response.headers,
    });
  } catch {
    return errorJson("Could not download file.", 500);
  }
});

app.all("*", async (c) => {
  if (!c.env.ASSETS) {
    return c.text("Frontend assets are not configured.", 503);
  }
  return c.env.ASSETS.fetch(c.req.raw);
});

export class TransferCoordinator {
  constructor(private readonly state: DurableObjectState) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname.startsWith("/create/")) {
      return this.createTransfer(
        request,
        url.pathname.slice("/create/".length)
      );
    }
    if (request.method === "GET" && url.pathname === "/get") {
      return this.getTransfer();
    }
    if (request.method === "GET" && url.pathname === "/file") {
      return this.getFile();
    }

    return new Response("Method not allowed", { status: 405 });
  }

  private async createTransfer(
    request: Request,
    routeCode: string
  ): Promise<Response> {
    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return new Response("Invalid transfer payload", { status: 400 });
    }

    const allowedFields = new Set(["meta", "file"]);
    const counts = new Map<string, number>();

    for (const [name] of form.entries()) {
      if (!allowedFields.has(name)) {
        return new Response(`Unexpected transfer field: ${name}`, {
          status: 400,
        });
      }
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }

    if (counts.get("meta") !== 1 || (counts.get("file") ?? 0) > 1) {
      return new Response("Invalid transfer payload", { status: 400 });
    }

    const rawMeta = form.get("meta");
    if (typeof rawMeta !== "string") {
      return new Response("Missing metadata", { status: 400 });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawMeta);
    } catch {
      return new Response("Invalid metadata JSON", { status: 400 });
    }

    if (!this.isValidMetadata(parsed)) {
      return new Response("Invalid transfer metadata", { status: 400 });
    }

    const meta = parsed;

    let decodedRouteCode: string;
    try {
      decodedRouteCode = decodeURIComponent(routeCode);
    } catch {
      return new Response("Invalid route code", { status: 400 });
    }

    if (decodedRouteCode !== meta.code) {
      return new Response("Transfer code mismatch", { status: 400 });
    }

    const fileEntry = form.get("file");
    let fileBytes: ArrayBuffer | undefined;

    if (fileEntry instanceof File) {
      fileBytes = await fileEntry.arrayBuffer();
      if (
        !meta.hasFile ||
        !meta.fileMeta ||
        fileBytes.byteLength !== meta.fileMeta.size
      ) {
        return new Response("File metadata mismatch", { status: 400 });
      }

      const ext = getExtension(meta.fileMeta.name);
      const validatedMime = resolveValidatedMimeType(
        new Uint8Array(fileBytes),
        ext
      );

      if (!validatedMime || validatedMime !== meta.fileMeta.mimeType) {
        return new Response("File content or metadata is invalid", {
          status: 400,
        });
      }
    } else if (meta.hasFile) {
      return new Response("Missing file data", { status: 400 });
    }

    if (!meta.hasFile && meta.fileMeta !== undefined) {
      return new Response("Unexpected file metadata", { status: 400 });
    }

    const created = await this.state.storage.transaction(async (txn) => {
      const existing = (await txn.get("transfer")) as StoredTransfer | undefined;
      if (existing && Date.now() < existing.expiresAt) return false;

      await txn.deleteAll();
      await txn.put("transfer", meta);
      if (fileBytes) await txn.put("fileBytes", fileBytes);

      return true;
    });

    if (!created) return new Response("Code already exists", { status: 409 });

    await this.state.storage.setAlarm(meta.expiresAt);
    return new Response("Created", { status: 201 });
  }

  private async getTransfer(): Promise<Response> {
    const result = await this.state.storage.transaction(async (txn) => {
      const transfer = (await txn.get("transfer")) as StoredTransfer | undefined;
      if (!transfer) return { status: 404 as const };

      if (Date.now() >= transfer.expiresAt) {
        await txn.deleteAll();
        return { status: 410 as const };
      }

      if (!transfer.oneTime) {
        return {
          status: 200 as const,
          transfer,
          fileBytes: undefined as ArrayBuffer | undefined,
        };
      }

      const fileBytes = transfer.hasFile
        ? ((await txn.get("fileBytes")) as ArrayBuffer | undefined)
        : undefined;

      if (transfer.hasFile && !fileBytes) return { status: 500 as const };

      await txn.deleteAll();
      return { status: 200 as const, transfer, fileBytes };
    });

    if (result.status === 404) return new Response("Not found", { status: 404 });
    if (result.status === 410) return new Response("Expired", { status: 410 });
    if (result.status === 500) {
      return new Response("File data missing", { status: 500 });
    }

    return Response.json(
      {
        transfer: result.transfer,
        fileBase64: result.fileBytes
          ? arrayBufferToBase64(result.fileBytes)
          : undefined,
      },
      {
        headers: {
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
        },
      }
    );
  }

  private async getFile(): Promise<Response> {
    const transfer = (await this.state.storage.get("transfer")) as
      | StoredTransfer
      | undefined;

    if (!transfer || !transfer.hasFile || !transfer.fileMeta) {
      return new Response("Not found", { status: 404 });
    }

    if (Date.now() >= transfer.expiresAt) {
      await this.state.storage.deleteAll();
      return new Response("Expired", { status: 410 });
    }

    if (transfer.oneTime) {
      return new Response("One-time file is retrieved with transfer", {
        status: 410,
      });
    }

    const fileBytes = (await this.state.storage.get("fileBytes")) as
      | ArrayBuffer
      | undefined;

    if (!fileBytes) return new Response("File not found", { status: 404 });

    const name = transfer.fileMeta.name;
    const fallbackName = name.replace(/[^a-zA-Z0-9.-]/g, "");
    const encodedName = encodeURIComponent(name);

    return new Response(fileBytes, {
      status: 200,
      headers: {
        "Content-Type":
          transfer.fileMeta.mimeType || "application/octet-stream",
        "Content-Disposition": `attachment; filename="${fallbackName}"; filename*=UTF-8''${encodedName}`,
        "Content-Length": String(transfer.fileMeta.size),
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      },
    });
  }

  private isValidMetadata(value: unknown): value is StoredTransfer {
    if (!value || typeof value !== "object") return false;
    const meta = value as Partial<StoredTransfer>;

    if (
      typeof meta.code !== "string" ||
      !isValidCode(meta.code) ||
      typeof meta.text !== "string" ||
      typeof meta.hasFile !== "boolean" ||
      typeof meta.oneTime !== "boolean" ||
      typeof meta.expiresAt !== "number" ||
      !Number.isSafeInteger(meta.expiresAt) ||
      meta.expiresAt <= Date.now() ||
      meta.expiresAt > Date.now() + 3600 * 1000
    ) {
      return false;
    }

    if (
      meta.text.length > MAX_TEXT_CHARS ||
      new TextEncoder().encode(meta.text).byteLength > MAX_TEXT_BYTES ||
      (!meta.text.trim() && !meta.hasFile)
    ) {
      return false;
    }

    if (meta.hasFile) {
      const fileMeta = meta.fileMeta;
      if (
        !fileMeta ||
        typeof fileMeta.name !== "string" ||
        fileMeta.name.length < 1 ||
        fileMeta.name.length > 120 ||
        /[/\\]/.test(fileMeta.name) ||
        typeof fileMeta.size !== "number" ||
        !Number.isInteger(fileMeta.size) ||
        fileMeta.size < 1 ||
        fileMeta.size > DEFAULT_MAX_FILE_BYTES ||
        typeof fileMeta.mimeType !== "string" ||
        !ALLOWED_EXTENSIONS.has(getExtension(fileMeta.name))
      ) {
        return false;
      }
    } else if (meta.fileMeta !== undefined) {
      return false;
    }

    return true;
  }

  async alarm(): Promise<void> {
    await this.state.storage.transaction(async (txn) => {
      const transfer = (await txn.get("transfer")) as StoredTransfer | undefined;
      if (!transfer || Date.now() >= transfer.expiresAt) {
        await txn.deleteAll();
      }
    });
  }
}

export class RateLimiter {
  constructor(private readonly state: DurableObjectState) {}

  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405 });
    }

    let value: unknown;
    try {
      value = await request.json();
    } catch {
      return new Response("Invalid config", { status: 400 });
    }

    if (!isValidRateLimitRequest(value)) {
      return new Response("Invalid config", { status: 400 });
    }

    const config = value;
    const allowed = await this.state.storage.transaction(async (txn) => {
      const current = ((await txn.get("count")) as number | undefined) ?? 0;
      if (current >= config.limit) return false;
      await txn.put("count", current + 1);
      return true;
    });

    await this.state.storage.setAlarm(config.expiresAt);

    return new Response(allowed ? "Allowed" : "Rate limited", {
      status: allowed ? 200 : 429,
      headers: { "Cache-Control": "no-store" },
    });
  }

  async alarm(): Promise<void> {
    await this.state.storage.deleteAll();
  }
}

export default app;