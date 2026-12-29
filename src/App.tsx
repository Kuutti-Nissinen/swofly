import { useCallback, useEffect, useRef, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import type {
  CreatedTransferResponse,
  RetrievedTransferResponse,
  TransferUiState,
} from "./types";

type ActiveTab = "send" | "receive";

const MAX_FILE_SIZE_BYTES = 2 * 1024 * 1024;
const ALLOWED_EXTENSIONS = [
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "pdf",
  "txt",
  "csv",
  "zip",
];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function validateFile(file: File): string | null {
  if (file.size <= 0) return "This file is empty.";
  if (file.size > MAX_FILE_SIZE_BYTES) return "File must be 2 MB or smaller.";

  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  if (!ALLOWED_EXTENSIONS.includes(ext)) {
    return "Supported files: PNG, JPG, WEBP, GIF, PDF, TXT, CSV, ZIP.";
  }

  return null;
}

function getSingleHttpUrl(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;

  try {
    const url = new URL(trimmed);
    return url.protocol === "http:" || url.protocol === "https:"
      ? url.toString()
      : null;
  } catch {
    return null;
  }
}

export function App() {
  const [activeTab, setActiveTab] = useState<ActiveTab>("send");
  const [textInput, setTextInput] = useState("");
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [oneTime, setOneTime] = useState(false);
  const [isDragging, setIsDragging] = useState(false);

  const [receiveCode, setReceiveCode] = useState("");
  const [uiState, setUiState] = useState<TransferUiState>("idle");
  const [notice, setNotice] = useState<string | null>(null);
  const [createdTransfer, setCreatedTransfer] =
    useState<CreatedTransferResponse | null>(null);
  const [retrievedTransfer, setRetrievedTransfer] =
    useState<RetrievedTransferResponse | null>(null);
  const [remainingSeconds, setRemainingSeconds] = useState<number | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const sendFormRef = useRef<HTMLFormElement | null>(null);

  const fetchTransferByCode = useCallback(async (rawCode: string) => {
    setNotice(null);
    const code = rawCode.trim().toUpperCase();

    if (!code) {
      setNotice("Type a sharing code first.");
      return;
    }

    setUiState("receiving");

    try {
      const res = await fetch(`/api/transfers/${encodeURIComponent(code)}`);

      if (res.status === 429) {
        setUiState("rate_limited");
        setNotice("Too many tries. Wait a few seconds and try again.");
        return;
      }

      if (res.status === 410) {
        setUiState("expired");
        setRetrievedTransfer(null);
        setNotice("This transfer has expired or was already opened.");
        return;
      }

      if (res.status === 404 || res.status === 400) {
        setUiState("invalid_code");
        setRetrievedTransfer(null);
        setNotice("No transfer found with that code.");
        return;
      }

      if (!res.ok) {
        let message = "Could not open the transfer.";

        try {
          const body = (await res.json()) as { error?: string };
          if (body?.error) message = body.error;
        } catch {
          // Keep the default message.
        }

        setUiState("network_error");
        setNotice(message);
        return;
      }

      const data = (await res.json()) as RetrievedTransferResponse;
      setRetrievedTransfer(data);
      setUiState("success");
    } catch {
      setUiState("network_error");
      setNotice("Connection issue. Check your internet and try again.");
    }
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const codeFromUrl = params.get("code")?.trim().toUpperCase();

    if (codeFromUrl) {
      setActiveTab("receive");
      setReceiveCode(codeFromUrl);
      void fetchTransferByCode(codeFromUrl);
    }
  }, [fetchTransferByCode]);

  useEffect(() => {
    const expiresAt =
      activeTab === "send"
        ? createdTransfer?.expiresAt
        : retrievedTransfer?.expiresAt;

    if (!expiresAt) {
      setRemainingSeconds(null);
      return;
    }

    const tick = () => {
      const diffMs = new Date(expiresAt).getTime() - Date.now();
      const secs = Math.max(0, Math.floor(diffMs / 1000));

      setRemainingSeconds(secs);

      if (secs <= 0) {
        setUiState("expired");

        if (activeTab === "send") {
          setCreatedTransfer(null);
        } else {
          setRetrievedTransfer(null);
        }
      }
    };

    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [activeTab, createdTransfer?.expiresAt, retrievedTransfer?.expiresAt]);

  const handleFileChange = (file: File | undefined) => {
    if (!file) return;

    const error = validateFile(file);

    if (error) {
      setNotice(error);
      setSelectedFile(null);
      return;
    }

    setNotice(null);
    setSelectedFile(file);
  };

  const handleCopy = async (value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setNotice(`${label} copied.`);
    } catch {
      setNotice(`Copy ${label.toLowerCase()} manually.`);
    }
  };

  const handleSendSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setNotice(null);

    if (!textInput.trim() && !selectedFile) {
      setNotice("Write some text, paste a link, or choose a file.");
      return;
    }

    if (selectedFile) {
      const error = validateFile(selectedFile);
      if (error) {
        setNotice(error);
        return;
      }
    }

    setUiState("uploading");

    try {
      const formData = new FormData();

      if (textInput.trim()) formData.append("text", textInput.trim());
      if (selectedFile) formData.append("file", selectedFile);
      formData.append("oneTime", String(oneTime));

      const res = await fetch("/api/transfers", {
        method: "POST",
        body: formData,
      });

      if (res.status === 429) {
        setUiState("rate_limited");
        setNotice("Too many requests. Try again in a moment.");
        return;
      }

      if (!res.ok) {
        let message = "Could not create the transfer.";

        try {
          const body = (await res.json()) as { error?: string };
          if (body?.error) message = body.error;
        } catch {
          // Keep the default message.
        }

        setUiState("network_error");
        setNotice(message);
        return;
      }

      const data = (await res.json()) as CreatedTransferResponse;
      setCreatedTransfer(data);
      setUiState("upload_complete");
    } catch {
      setUiState("network_error");
      setNotice("Connection issue while sending. Try again.");
    }
  };

  const handleReceiveSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await fetchTransferByCode(receiveCode);
  };

  const handleClearSend = () => {
    setTextInput("");
    setSelectedFile(null);
    setOneTime(false);
    setCreatedTransfer(null);
    setNotice(null);
    setUiState("idle");

    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  };

  const timeLeft =
    remainingSeconds === null
      ? null
      : `${Math.floor(remainingSeconds / 60)}:${String(
          remainingSeconds % 60
        ).padStart(2, "0")}`;

  const linkUrl = retrievedTransfer?.text
    ? getSingleHttpUrl(retrievedTransfer.text)
    : null;

  return (
    <div className="flex min-h-screen flex-col overflow-x-hidden bg-[#0d192f] font-normal text-[#e8eef7]">
      <header className="border-b border-[#8fb3e8]/15 bg-[#193158]/95 backdrop-blur">
        <div className="relative mx-auto flex min-h-16 w-full max-w-7xl items-center justify-between gap-2 px-3 py-2 sm:min-h-20 sm:gap-4 sm:px-8">
          <a
            href="/"
            onClick={(e) => {
              if (window.location.search) {
                e.preventDefault();
                window.history.replaceState({}, "", "/");
              }

              setActiveTab("send");
              setReceiveCode("");
              setRetrievedTransfer(null);
              setNotice(null);
              setUiState("idle");
            }}
            aria-label="Swofly.com home"
            className="z-10 flex min-w-0 shrink items-center gap-0.5"
          >
            <img
              src="/logo.png"
              alt=""
              className="h-9 w-9 shrink-0 object-contain sm:h-12 sm:w-12"
              width="48"
              height="48"
            />
            <span
              className="truncate text-base tracking-[-0.5px] text-[#f4f7fb] sm:text-[21px]"
              style={{ fontFamily: "'Poppins', sans-serif" }}
            >
              Swofly.com
            </span>
          </a>

          <a
            href="https://github.com/kuutti-nissinen/swofly"
            target="_blank"
            rel="noopener noreferrer"
            className="absolute left-1/2 top-1/2 max-w-[42vw] -translate-x-1/2 -translate-y-1/2 truncate rounded-full px-2 py-1 text-center text-[10px] text-[#bae6fd] transition hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#7dd3fc] sm:max-w-none sm:px-3 sm:text-sm"
          >
            Open Source on GitHub
          </a>

          <span className="z-10 shrink-0 rounded-full border border-[#7dd3fc]/25 bg-[#244375] px-2 py-1 text-[10px] text-[#bae6fd] sm:px-3.5 sm:text-xs">
            <span className="sm:hidden">100% Free • No Ads • No Sign-up</span>
            <span className="hidden sm:inline">100% Free • No Ads • No Sign-up</span>
          </span>
        </div>
      </header>

      <main className="mx-auto w-full max-w-xl flex-1 space-y-5 px-4 py-7 sm:space-y-6 sm:px-5 sm:py-10">
        <div className="space-y-2 text-center">
          <h1 className="text-2xl font-normal tracking-[-0.3px] text-[#f4f7fb] sm:text-3xl">
            Move text or files between devices
          </h1>
          <p className="text-sm leading-relaxed text-[#b7c7df]">
            Simple, calm, and no account needed. Choose what you want to do.
          </p>
        </div>

        <div className="grid grid-cols-2 gap-2 rounded-2xl border border-[#8fb3e8]/15 bg-[#193158] p-1.5">
          <button
            type="button"
            onClick={() => {
              setActiveTab("send");
              setNotice(null);
            }}
            className={`min-w-0 rounded-xl px-2 py-2.5 text-xs transition sm:px-4 sm:text-sm ${
              activeTab === "send"
                ? "bg-white text-[#0d192f] shadow-sm"
                : "text-[#d7e3f4] hover:bg-[#234173] hover:text-white"
            }`}
          >
            Send something
          </button>

          <button
            type="button"
            onClick={() => {
              setActiveTab("receive");
              setNotice(null);
            }}
            className={`min-w-0 rounded-xl px-2 py-2.5 text-xs transition sm:px-4 sm:text-sm ${
              activeTab === "receive"
                ? "bg-white text-[#0d192f] shadow-sm"
                : "text-[#d7e3f4] hover:bg-[#234173] hover:text-white"
            }`}
          >
            Open with code
          </button>
        </div>

        {notice && (
          <div
            role="status"
            aria-live="polite"
            className="flex items-start justify-between gap-3 rounded-xl border border-[#7dd3fc]/30 bg-[#224173] px-4 py-3 text-sm text-[#e0f2fe]"
          >
            <span className="min-w-0 break-words">{notice}</span>
            <button
              type="button"
              onClick={() => setNotice(null)}
              className="shrink-0 text-xs text-[#7dd3fc] underline underline-offset-2 hover:text-white"
            >
              OK
            </button>
          </div>
        )}

        {activeTab === "send" ? (
          <section className="space-y-5 rounded-2xl border border-[#8fb3e8]/15 bg-[#193158] p-4 sm:p-6">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <h2 className="text-base text-[#f4f7fb]">
                  Send text, link, or file
                </h2>
                <p className="mt-0.5 text-xs text-[#9cb0cf]">
                  Create a short code or QR link
                </p>
              </div>

              {(textInput || selectedFile || createdTransfer) && (
                <button
                  type="button"
                  onClick={handleClearSend}
                  className="shrink-0 text-xs text-[#c5d5ec] underline underline-offset-2 transition hover:text-[#7dd3fc]"
                >
                  Clear
                </button>
              )}
            </div>

            <form
              ref={sendFormRef}
              onSubmit={handleSendSubmit}
              className="space-y-4"
            >
              <textarea
                rows={4}
                value={textInput}
                onChange={(e) => setTextInput(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                    e.preventDefault();
                    sendFormRef.current?.requestSubmit();
                  }
                }}
                placeholder="Write a note or paste a link here..."
                className="w-full resize-y rounded-xl border border-[#8fb3e8]/20 bg-[#0d192f] px-4 py-3 text-base text-[#f4f7fb] placeholder:text-[#8fa3c4] focus:border-[#7dd3fc]/70 focus:outline-none transition sm:text-sm"
              />

              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDragging(true);
                }}
                onDragLeave={() => setIsDragging(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsDragging(false);
                  handleFileChange(e.dataTransfer.files?.[0]);
                }}
                onClick={() => fileInputRef.current?.click()}
                role="button"
                tabIndex={0}
                aria-label="Choose a file to upload"
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    fileInputRef.current?.click();
                  }
                }}
                className={`cursor-pointer rounded-xl border border-dashed px-3 py-4 text-center transition sm:px-4 ${
                  isDragging
                    ? "border-[#7dd3fc] bg-[#7dd3fc]/10"
                    : "border-[#8fb3e8]/25 bg-[#0d192f]/80 hover:border-[#7dd3fc]/50 hover:bg-[#0d192f]"
                }`}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  className="hidden"
                  onChange={(e) => handleFileChange(e.target.files?.[0])}
                />
                <p className="text-sm text-[#e8eef7]">
                  Add a file{" "}
                  <span className="text-[#7dd3fc] underline underline-offset-2">
                    from your device
                  </span>
                </p>
                <p className="mt-1 text-xs leading-relaxed text-[#9cb0cf]">
                  PNG, JPG, WEBP, GIF, PDF, TXT, CSV, ZIP • Max 2 MB
                </p>
              </div>

              {selectedFile && (
                <div className="flex min-w-0 items-center justify-between gap-3 rounded-xl border border-[#7dd3fc]/30 bg-[#0d192f] px-3 py-2.5 text-xs text-[#f4f7fb] sm:px-4">
                  <div className="min-w-0 truncate">
                    <span>{selectedFile.name}</span>
                    <span className="ml-2 text-[#9cb0cf]">
                      {formatBytes(selectedFile.size)}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedFile(null);
                      if (fileInputRef.current) {
                        fileInputRef.current.value = "";
                      }
                    }}
                    className="shrink-0 text-[#7dd3fc] underline underline-offset-2 hover:text-white"
                  >
                    Remove
                  </button>
                </div>
              )}

              <label className="flex cursor-pointer select-none items-start gap-2.5 pt-0.5 text-xs text-[#d7e3f4]">
                <input
                  type="checkbox"
                  checked={oneTime}
                  onChange={(e) => setOneTime(e.target.checked)}
                  className="mt-0.5 h-4 w-4 shrink-0 rounded border-[#8fb3e8]/40 bg-[#0d192f] text-[#7dd3fc] focus:ring-0"
                />
                <span>Delete right after someone opens it</span>
              </label>

              <button
                type="submit"
                disabled={uiState === "uploading"}
                className="w-full rounded-xl bg-[#f97316] px-4 py-3 text-sm text-white shadow-sm transition hover:bg-[#ea580c] disabled:opacity-50"
              >
                {uiState === "uploading" ? "Creating code..." : "Get sharing code"}
              </button>
            </form>

            {createdTransfer && (
              <div className="space-y-4 rounded-xl border border-[#8fb3e8]/20 bg-[#0d192f] p-3 sm:p-5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-xs text-[#9cb0cf]">Your code</p>
                    <p className="mt-0.5 break-all font-mono text-xl tracking-widest text-[#7dd3fc] sm:text-2xl">
                      {createdTransfer.code}
                    </p>
                  </div>

                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => handleCopy(createdTransfer.code, "Code")}
                      className="rounded-lg bg-[#f97316] px-3 py-1.5 text-xs text-white transition hover:bg-[#ea580c]"
                    >
                      Copy code
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        handleCopy(createdTransfer.shareUrl, "Link")
                      }
                      className="rounded-lg border border-[#8fb3e8]/25 bg-[#193158] px-3 py-1.5 text-xs text-[#f4f7fb] transition hover:bg-[#234173]"
                    >
                      Copy link
                    </button>
                  </div>
                </div>

                <div className="flex min-w-0 items-center gap-3 border-t border-[#8fb3e8]/15 pt-4 sm:gap-4">
                  <div className="shrink-0 rounded-xl bg-[#eef2f8] p-2">
                    <QRCodeSVG
                      value={createdTransfer.shareUrl}
                      size={84}
                      bgColor="#eef2f8"
                      fgColor="#193158"
                    />
                  </div>

                  <div className="min-w-0 flex-1 space-y-1 text-xs">
                    <p className="text-[#e8eef7]">
                      Scan with your phone or open the link
                    </p>
                    <p className="break-all font-mono text-[11px] text-[#9cb0cf]">
                      {createdTransfer.shareUrl}
                    </p>
                    {timeLeft && (
                      <p className="text-[#7dd3fc]/90">
                        Expires in {timeLeft}
                      </p>
                    )}
                  </div>
                </div>
              </div>
            )}
          </section>
        ) : (
          <section className="space-y-5 rounded-2xl border border-[#8fb3e8]/15 bg-[#193158] p-4 sm:p-6">
            <div>
              <h2 className="text-base text-[#f4f7fb]">Open shared item</h2>
              <p className="mt-0.5 text-xs text-[#b7c7df]">
                Type the code from the other device
              </p>
            </div>

            <form
              onSubmit={handleReceiveSubmit}
              className="flex min-w-0 flex-col gap-2.5 sm:flex-row"
            >
              <input
                type="text"
                value={receiveCode}
                onChange={(e) => setReceiveCode(e.target.value.toUpperCase())}
                placeholder="Enter code"
                className="min-w-0 flex-1 rounded-xl border border-[#8fb3e8]/20 bg-[#0d192f] px-4 py-3 text-base font-mono uppercase tracking-wider text-[#f4f7fb] placeholder:font-sans placeholder:normal-case placeholder:tracking-normal placeholder:text-[#8fa3c4] focus:border-[#7dd3fc]/70 focus:outline-none transition sm:text-sm"
              />
              <button
                type="submit"
                disabled={uiState === "receiving"}
                className="shrink-0 rounded-xl bg-[#f97316] px-5 py-3 text-sm text-white shadow-sm transition hover:bg-[#ea580c] disabled:opacity-50"
              >
                {uiState === "receiving" ? "Opening..." : "Open"}
              </button>
            </form>

            {retrievedTransfer ? (
              <div className="space-y-4 rounded-xl border border-[#8fb3e8]/20 bg-[#0d192f] p-3 sm:p-5">
                <div className="flex items-center justify-between gap-3 border-b border-[#8fb3e8]/15 pb-3 text-xs text-[#9cb0cf]">
                  <span className="min-w-0 truncate font-mono text-[#f4f7fb]">
                    {retrievedTransfer.code}
                  </span>
                  {timeLeft && (
                    <span className="shrink-0 font-mono text-[#7dd3fc]/90">
                      {timeLeft} left
                    </span>
                  )}
                </div>

                {retrievedTransfer.text && (
                  <div className="space-y-2.5">
                    <div className="flex flex-wrap justify-end gap-2">
                      {linkUrl && (
                        <a
                          href={linkUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="rounded-lg bg-[#f97316] px-3 py-1.5 text-xs text-white transition hover:bg-[#ea580c]"
                        >
                          Open link
                        </a>
                      )}
                      <button
                        type="button"
                        onClick={() =>
                          handleCopy(retrievedTransfer.text ?? "", "Text")
                        }
                        className="rounded-lg border border-[#8fb3e8]/25 bg-[#193158] px-3 py-1.5 text-xs text-[#f4f7fb] transition hover:bg-[#234173]"
                      >
                        Copy text
                      </button>
                    </div>

                    <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded-xl border border-[#8fb3e8]/15 bg-[#193158]/70 p-3.5 text-sm leading-relaxed text-[#f4f7fb]">
                      {retrievedTransfer.text}
                    </pre>
                  </div>
                )}

                {retrievedTransfer.fileMeta && retrievedTransfer.downloadUrl && (
                  <div className="flex min-w-0 items-center justify-between gap-3 rounded-xl border border-[#8fb3e8]/15 bg-[#193158]/70 p-3.5">
                    <div className="min-w-0">
                      <p className="truncate text-sm text-[#f4f7fb]">
                        {retrievedTransfer.fileMeta.name}
                      </p>
                      <p className="mt-0.5 text-xs text-[#9cb0cf]">
                        {formatBytes(retrievedTransfer.fileMeta.size)}
                      </p>
                    </div>
                    <a
                      href={retrievedTransfer.downloadUrl}
                      download={retrievedTransfer.fileMeta.name}
                      className="shrink-0 rounded-lg bg-[#f97316] px-3.5 py-2 text-xs text-white transition hover:bg-[#ea580c]"
                    >
                      Download
                    </a>
                  </div>
                )}
              </div>
            ) : (
              <div className="rounded-xl border border-[#8fb3e8]/15 bg-[#0d192f]/70 px-4 py-8 text-center text-xs text-[#9cb0cf]">
                Enter a code above to see the shared text, link, or file.
              </div>
            )}
          </section>
        )}

        <p className="text-center text-xs leading-relaxed text-[#8fa3c4]">
          Items are deleted automatically after 10 minutes. Connection uses
          HTTPS.
        </p>
      </main>

      <footer className="border-t border-[#8fb3e8]/15 bg-[#193158]">
        <div className="mx-auto flex w-full max-w-7xl flex-col items-center justify-between gap-3 px-4 py-4 text-xs text-[#b7c7df] sm:flex-row sm:px-8">
          <span>Swofly.com</span>
          <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2">
            <a href="/PRIVACY.md" className="transition hover:text-[#7dd3fc]">
              Privacy
            </a>
            <a href="/SECURITY.md" className="transition hover:text-[#7dd3fc]">
              Security
            </a>
            <a href="/LICENSE" className="transition hover:text-[#7dd3fc]">
              MIT License
            </a>
          </div>
        </div>
      </footer>
    </div>
  );
}

export default App;
