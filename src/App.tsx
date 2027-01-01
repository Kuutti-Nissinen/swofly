import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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

function base64ToBlobUrl(base64: string, mimeType: string): string {
  const binaryString = atob(base64);
  const len = binaryString.length;
  const bytes = new Uint8Array(len);

  for (let i = 0; i < len; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }

  const blob = new Blob([bytes], {
    type: mimeType || "application/octet-stream",
  });
  return URL.createObjectURL(blob);
}

export function App() {
  const [activeTab, setActiveTab] = useState<ActiveTab>("send");
  const [textInput, setTextInput] = useState("");
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [oneTime, setOneTime] = useState(false);
  const [isDragging, setIsDragging] = useState(false);

  const [receiveCode, setReceiveCode] = useState("");
  const [pendingUrlCode, setPendingUrlCode] = useState<string | null>(null);
  const [uiState, setUiState] = useState<TransferUiState>("idle");
  const [notice, setNotice] = useState<string | null>(null);
  const [createdTransfer, setCreatedTransfer] =
    useState<CreatedTransferResponse | null>(null);
  const [retrievedTransfer, setRetrievedTransfer] =
    useState<RetrievedTransferResponse | null>(null);
  const [remainingSeconds, setRemainingSeconds] = useState<number | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const sendFormRef = useRef<HTMLFormElement | null>(null);

  // Luo paikallinen Blob-osoite kertakäyttöisille (oneTime) base64-tiedostoille
  const oneTimeBlobUrl = useMemo(() => {
    if (!retrievedTransfer?.fileBase64) return null;
    try {
      return base64ToBlobUrl(
        retrievedTransfer.fileBase64,
        retrievedTransfer.fileMeta?.mimeType ?? "application/octet-stream"
      );
    } catch {
      return null;
    }
  }, [retrievedTransfer?.fileBase64, retrievedTransfer?.fileMeta?.mimeType]);

  // Vapauta Blob-muisti, kun siirto suljetaan tai vaihtuu
  useEffect(() => {
    return () => {
      if (oneTimeBlobUrl) {
        URL.revokeObjectURL(oneTimeBlobUrl);
      }
    };
  }, [oneTimeBlobUrl]);

  const effectiveDownloadUrl =
    retrievedTransfer?.downloadUrl ?? oneTimeBlobUrl ?? null;

  const fetchTransferByCode = useCallback(async (rawCode: string) => {
    setNotice(null);
    setPendingUrlCode(null);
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
          // Säilytetään oletusviesti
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

  // Esitäytä koodi URL-parametrista
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const codeFromUrl = params.get("code")?.trim().toUpperCase();

    if (codeFromUrl) {
      setActiveTab("receive");
      setReceiveCode(codeFromUrl);
      setPendingUrlCode(codeFromUrl);
    }
  }, []);

  // Laskuri vanhenemisajalle aktiivisen välilehden mukaan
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
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
      return;
    }

    setNotice(null);
    setSelectedFile(file);
  };

  const handleCopy = async (value: string, label: string) => {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(value);
        setNotice(`${label} copied.`);
        return;
      }
      throw new Error("Clipboard API unavailable");
    } catch {
      try {
        const textArea = document.createElement("textarea");
        textArea.value = value;
        textArea.style.position = "fixed";
        textArea.style.left = "-9999px";
        textArea.setAttribute("readonly", "");
        document.body.appendChild(textArea);
        textArea.select();
        const copied = document.execCommand("copy");
        document.body.removeChild(textArea);

        if (copied) {
          setNotice(`${label} copied.`);
        } else {
          setNotice(`Copy ${label.toLowerCase()} manually.`);
        }
      } catch {
        setNotice(`Copy ${label.toLowerCase()} manually.`);
      }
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
      formData.append("text", textInput.trim());

      if (selectedFile) {
        formData.append("file", selectedFile);
      }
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
          // Säilytetään oletusviesti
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
    <div className="min-h-screen bg-[#091120] text-[#f4f7fb] flex flex-col justify-between selection:bg-[#7dd3fc]/30">
      {/* Header */}
      <header className="border-b border-[#8fb3e8]/15 bg-[#0d192f]/60 backdrop-blur-md sticky top-0 z-20">
        <div className="max-w-3xl mx-auto px-4 py-3.5 flex items-center justify-between">
          <a
            href="/"
            onClick={(e) => {
              if (window.location.search) {
                e.preventDefault();
                window.history.replaceState({}, "", "/");
              }
              setActiveTab("send");
              setReceiveCode("");
              setPendingUrlCode(null);
              setRetrievedTransfer(null);
              setNotice(null);
              setUiState("idle");
            }}
            aria-label="Swofly.com home"
            className="flex min-w-0 shrink items-center gap-2.5"
          >
            <img
              src="/logo.png"
              alt="Swofly.com logo"
              className="h-7 w-7 sm:h-8 sm:w-8 rounded-lg object-contain shrink-0"
            />
            <span
              className="truncate text-base tracking-[-0.5px] text-[#f4f7fb] sm:text-[21px] font-bold"
              style={{ fontFamily: "'Poppins', sans-serif" }}
            >
              Swofly.com
            </span>
          </a>

          <div className="flex items-center gap-3 text-xs text-[#8fa3c4]">
            <a
              href="https://github.com/kuutti-nissinen/Swofly"
              target="_blank"
              rel="noreferrer"
              className="hover:text-white transition"
            >
              GitHub
            </a>
            <span>•</span>
            <span>Free • No Ads</span>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="max-w-3xl mx-auto w-full px-4 py-8 flex-1 flex flex-col">
        <div className="text-center mb-8">
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight mb-2">
            Move text or files between devices
          </h1>
          <p className="text-sm text-[#8fa3c4]">
            Simple, calm, and no account needed. Choose what you want to do.
          </p>
        </div>

        {/* Navigation Tabs */}
        <div className="grid grid-cols-2 gap-2 bg-[#0d192f] p-1.5 rounded-2xl border border-[#8fb3e8]/15 mb-6">
          <button
            type="button"
            onClick={() => {
              setActiveTab("send");
              setNotice(null);
              setUiState(createdTransfer ? "upload_complete" : "idle");
            }}
            className={`min-w-0 rounded-xl px-3 py-2.5 text-sm font-medium transition ${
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
              setUiState(retrievedTransfer ? "success" : "idle");
            }}
            className={`min-w-0 rounded-xl px-3 py-2.5 text-sm font-medium transition ${
              activeTab === "receive"
                ? "bg-white text-[#0d192f] shadow-sm"
                : "text-[#d7e3f4] hover:bg-[#234173] hover:text-white"
            }`}
          >
            Open with code
          </button>
        </div>

        {/* Notice Banner */}
        {notice && (
          <div className="mb-6 rounded-xl border border-[#7dd3fc]/30 bg-[#7dd3fc]/10 p-4 text-sm text-[#7dd3fc] flex items-center justify-between gap-3">
            <span>{notice}</span>
            <button
              type="button"
              onClick={() => setNotice(null)}
              className="shrink-0 text-xs text-[#7dd3fc] underline underline-offset-2 hover:text-white"
            >
              OK
            </button>
          </div>
        )}

        {/* Active Tab View */}
        {activeTab === "send" ? (
          <form
            ref={sendFormRef}
            onSubmit={handleSendSubmit}
            className="space-y-6 bg-[#0d192f]/40 border border-[#8fb3e8]/15 p-6 rounded-2xl"
          >
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold">
                Send text, link, or file
              </h2>
              {(textInput || selectedFile || createdTransfer) && (
                <button
                  type="button"
                  onClick={handleClearSend}
                  className="text-xs text-[#8fa3c4] hover:text-white underline underline-offset-2"
                >
                  Clear
                </button>
              )}
            </div>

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
              className="w-full resize-y rounded-xl border border-[#8fb3e8]/20 bg-[#0d192f] px-4 py-3 text-base text-[#f4f7fb] placeholder:text-[#8fa3c4] transition focus:border-[#7dd3fc]/70 focus:outline-none sm:text-sm"
            />

            {/* File Upload Box */}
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
                accept=".png,.jpg,.jpeg,.webp,.gif,.pdf,.txt,.csv,.zip,image/png,image/jpeg,image/webp,image/gif,application/pdf,text/plain,text/csv,application/zip"
                className="hidden"
                onChange={(e) => handleFileChange(e.target.files?.[0])}
              />
              <div className="text-sm font-medium text-[#f4f7fb]">
                {selectedFile ? selectedFile.name : "Add a file"}
              </div>
              <div className="text-xs text-[#8fa3c4] mt-1">
                {selectedFile
                  ? formatBytes(selectedFile.size)
                  : "PNG, JPG, WEBP, GIF, PDF, TXT, CSV, ZIP • Max 2 MB"}
              </div>

              {selectedFile && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setSelectedFile(null);
                    if (fileInputRef.current) {
                      fileInputRef.current.value = "";
                    }
                  }}
                  className="mt-2 text-xs text-[#7dd3fc] underline underline-offset-2 hover:text-white"
                >
                  Remove
                </button>
              )}
            </div>

            {/* One-time toggle */}
            <div className="flex items-center gap-2">
              <input
                type="checkbox"
                id="oneTime"
                checked={oneTime}
                onChange={(e) => setOneTime(e.target.checked)}
                className="rounded border-[#8fb3e8]/20 bg-[#0d192f] text-[#f97316] focus:ring-0"
              />
              <label
                htmlFor="oneTime"
                className="text-sm text-[#d7e3f4] cursor-pointer"
              >
                One-time transfer (delete immediately after opening)
              </label>
            </div>

            <button
              type="submit"
              disabled={uiState === "uploading"}
              className="w-full rounded-xl bg-[#f97316] px-4 py-3 text-sm font-medium text-white shadow-sm transition hover:bg-[#ea580c] disabled:opacity-50"
            >
              {uiState === "uploading" ? "Creating code..." : "Get sharing code"}
            </button>

            {createdTransfer && (
              <div className="mt-6 rounded-xl border border-[#8fb3e8]/20 bg-[#091120] p-4 text-center space-y-4">
                <div>
                  <div className="text-xs text-[#8fa3c4] uppercase tracking-wider mb-1">
                    Your code
                  </div>
                  <div className="text-3xl font-mono font-bold tracking-widest text-[#7dd3fc]">
                    {createdTransfer.code}
                  </div>
                </div>

                <div className="flex justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => handleCopy(createdTransfer.code, "Code")}
                    className="rounded-lg bg-[#f97316] px-3 py-2 text-xs font-medium text-white transition hover:bg-[#ea580c]"
                  >
                    Copy code
                  </button>
                  <button
                    type="button"
                    onClick={() => handleCopy(createdTransfer.shareUrl, "Link")}
                    className="rounded-lg border border-[#8fb3e8]/25 bg-[#193158] px-3 py-2 text-xs text-[#f4f7fb] transition hover:bg-[#234173]"
                  >
                    Copy link
                  </button>
                </div>

                <div className="flex justify-center py-2">
                  <div className="bg-white p-2 rounded-xl">
                    <QRCodeSVG value={createdTransfer.shareUrl} size={120} />
                  </div>
                </div>

                <div className="text-xs text-[#8fa3c4]">
                  Scan with your phone or open the link: <br />
                  <span className="text-[#f4f7fb] truncate block max-w-xs mx-auto">
                    {createdTransfer.shareUrl}
                  </span>
                </div>

                {timeLeft && (
                  <div className="text-xs text-amber-400">
                    Expires in {timeLeft}
                  </div>
                )}
              </div>
            )}
          </form>
        ) : (
          <form
            onSubmit={handleReceiveSubmit}
            className="space-y-6 bg-[#0d192f]/40 border border-[#8fb3e8]/15 p-6 rounded-2xl"
          >
            <div>
              <h2 className="text-base font-semibold mb-1">Open shared item</h2>
              <p className="text-xs text-[#8fa3c4]">
                Type the code from the other device
              </p>
            </div>

            {pendingUrlCode && !retrievedTransfer && (
              <div className="rounded-xl bg-[#193158] p-3 text-xs text-[#d7e3f4]">
                Link detected for code{" "}
                <strong className="font-mono">{pendingUrlCode}</strong>. Press
                Open below to view it.
              </div>
            )}

            <div className="flex gap-2">
              <input
                type="text"
                value={receiveCode}
                onChange={(e) => {
                  setReceiveCode(e.target.value.toUpperCase());
                  if (pendingUrlCode) setPendingUrlCode(null);
                }}
                autoCapitalize="characters"
                autoCorrect="off"
                autoComplete="off"
                spellCheck={false}
                placeholder="Enter code"
                className="min-w-0 flex-1 rounded-xl border border-[#8fb3e8]/20 bg-[#0d192f] px-4 py-3 text-base font-mono uppercase tracking-wider text-[#f4f7fb] placeholder:font-sans placeholder:normal-case placeholder:tracking-normal placeholder:text-[#8fa3c4] transition focus:border-[#7dd3fc]/70 focus:outline-none sm:text-sm"
              />
              <button
                type="submit"
                disabled={uiState === "receiving"}
                className="shrink-0 rounded-xl bg-[#f97316] px-5 py-3 text-sm font-medium text-white shadow-sm transition hover:bg-[#ea580c] disabled:opacity-50"
              >
                {uiState === "receiving" ? "Opening..." : "Open"}
              </button>
            </div>

            {retrievedTransfer ? (
              <div className="mt-6 rounded-xl border border-[#8fb3e8]/20 bg-[#091120] p-4 space-y-4">
                <div className="flex items-center justify-between border-b border-[#8fb3e8]/10 pb-3">
                  <span className="font-mono text-sm text-[#7dd3fc]">
                    {retrievedTransfer.code}
                  </span>
                  {retrievedTransfer.oneTime && (
                    <span className="text-xs bg-amber-500/10 text-amber-400 px-2 py-0.5 rounded-md">
                      One-time (deleted from server)
                    </span>
                  )}
                  {timeLeft && (
                    <span className="text-xs text-[#8fa3c4]">
                      {timeLeft} left
                    </span>
                  )}
                </div>

                {retrievedTransfer.text && (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs text-[#8fa3c4]">Text / Link</span>
                      <div className="flex gap-2">
                        {linkUrl && (
                          <a
                            href={linkUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="rounded-lg bg-[#7dd3fc] px-3 py-1.5 text-xs font-medium text-[#0d192f] transition hover:bg-[#67e8f9]"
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
                    </div>
                    <div className="p-3 rounded-xl bg-[#0d192f] text-sm font-mono break-all text-[#f4f7fb]">
                      {retrievedTransfer.text}
                    </div>
                  </div>
                )}

                {retrievedTransfer.fileMeta && effectiveDownloadUrl && (
                  <div className="flex items-center justify-between p-3 rounded-xl bg-[#0d192f]">
                    <div className="min-w-0 mr-3">
                      <div className="text-sm font-medium truncate text-[#f4f7fb]">
                        {retrievedTransfer.fileMeta.name}
                      </div>
                      <div className="text-xs text-[#8fa3c4]">
                        {formatBytes(retrievedTransfer.fileMeta.size)}
                      </div>
                    </div>
                    <a
                      href={effectiveDownloadUrl}
                      download={retrievedTransfer.fileMeta.name}
                      className="shrink-0 rounded-lg bg-[#f97316] px-4 py-2 text-xs font-medium text-white transition hover:bg-[#ea580c]"
                    >
                      Download
                    </a>
                  </div>
                )}
              </div>
            ) : (
              <div className="text-center py-8 text-sm text-[#8fa3c4]">
                Enter a code above to see the shared text, link, or file.
              </div>
            )}
          </form>
        )}
      </main>

      {/* Footer */}
      <footer className="border-t border-[#8fb3e8]/15 bg-[#0d192f]/40 py-6 text-center text-xs text-[#8fa3c4]">
        <div className="max-w-3xl mx-auto px-4 space-y-2">
          <p>
            Items are deleted automatically after 10 minutes. Connection uses
            HTTPS.
          </p>
          <div className="flex justify-center gap-4 text-[#d7e3f4]">
            <a href="/privacy" className="hover:underline">
              Privacy
            </a>
            <span>•</span>
            <a href="/security" className="hover:underline">
              Security
            </a>
            <span>•</span>
            <a href="/license" className="hover:underline">
              MIT License
            </a>
          </div>
          <p className="text-slate-500 pt-2">Swofly.com</p>
        </div>
      </footer>
    </div>
  );
}

export default App;