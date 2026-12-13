document.getElementById('convertBtn').addEventListener('click', async () => {
  const statusDiv = document.getElementById('status');
  const outputTextArea = document.getElementById('output');
  statusDiv.innerText = "Extracting page content...";

  try {
    // 1. Haetaan aktiivinen välilehti
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab) {
      statusDiv.innerText = "No active tab found.";
      return;
    }

    // 2. Haetaan sivun koko HTML-rakenne turvallisesti suoraan välilehdeltä
    const sourceResult = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        return {
          html: document.documentElement.outerHTML,
          url: window.location.href
        };
      }
    });

    if (!sourceResult || !sourceResult[0] || !sourceResult[0].result) {
      throw new Error("Could not access page content. Try refreshing the page.");
    }

    const { html, url } = sourceResult[0].result;
    statusDiv.innerText = "Cleaning & parsing content...";

    // 3. Luodaan väliaikainen DOM-rakenne popupin sisälle, jotta Readability voi analysoida sen
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, 'text/html');

    // 4. Ajetaan Mozilla Readability -algoritmi sisällön puhdistamiseen
    const reader = new Readability(doc);
    const article = reader.parse();

    if (!article || !article.content) {
      throw new Error("Failed to parse main content from this page.");
    }

    statusDiv.innerText = "Converting to Markdown...";

    // 5. Alustetaan Turndown ja muutetaan siivottu HTML puhtaaksi Markdowniksi
    const turndownService = new TurndownService({
      headingStyle: 'atx',
      codeBlockStyle: 'fenced'
    });
    
    const markdown = turndownService.turndown(article.content);

    // 6. Muotoillaan lopullinen teksti, joka sisältää otsikon ja lähdelinkin tekoälyä varten
    const finalOutput = `# ${article.title}\n\n**Source:** ${url}\n\n---\n\n${markdown}`;

    // Näytetään tulos laatikossa ja kopioidaan se leikepöydälle
    outputTextArea.value = finalOutput;
    await navigator.clipboard.writeText(finalOutput);
    
    statusDiv.innerText = "Copied to clipboard automatically! 🌟";

  } catch (error) {
    statusDiv.innerText = "Error: " + error.message;
    console.error(error);
  }
});
