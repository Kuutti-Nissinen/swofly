
const form = document.getElementById("convert-form");
const input = document.getElementById("url-input");
const button = document.getElementById("convert-button");
const status = document.getElementById("status");
const resultSection = document.getElementById("result-section");
const output = document.getElementById("markdown-output");
const copyButton = document.getElementById("copy-button");

form.addEventListener("submit", async (event) => {
  event.preventDefault();

  const targetUrl = input.value.trim();

  if (!targetUrl) {
    status.textContent = "Please enter a webpage URL.";
    return;
  }

  try {
    const parsedUrl = new URL(targetUrl);

    if (!["http:", "https:"].includes(parsedUrl.protocol)) {
      throw new Error("Only HTTP and HTTPS URLs are supported.");
    }

    button.disabled = true;
    button.textContent = "Converting...";
    status.textContent = "Fetching and converting webpage...";
    resultSection.classList.add("hidden");
    output.textContent = "";

    const response = await fetch(
      `/api/convert?url=${encodeURIComponent(parsedUrl.href)}`
    );

    if (!response.ok) {
      let message = "Conversion failed.";

      try {
        const error = await response.json();
        message = error.error || message;
      } catch {
        // Keep default error message.
      }

      throw new Error(message);
    }

    const markdown = await response.text();

    if (!markdown.trim()) {
      throw new Error("No readable content found on this webpage.");
    }

    output.textContent = markdown;
    resultSection.classList.remove("hidden");
    status.textContent = "✓ Conversion completed successfully.";

  } catch (error) {
    status.textContent = error.message || "Something went wrong.";
  } finally {
    button.disabled = false;
    button.textContent = "Convert →";
  }
});

copyButton.addEventListener("click", async () => {
  const markdown = output.textContent;

  try {
    await navigator.clipboard.writeText(markdown);
    copyButton.textContent = "Copied!";
  } catch {
    status.textContent = "Unable to copy. Please select the text manually.";
  }

  setTimeout(() => {
    copyButton.textContent = "Copy";
  }, 2000);
});
