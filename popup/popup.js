const DEFAULT_SHEET_URL = "https://docs.google.com/spreadsheets/d/1SWvuA9hZmD624AdBRoWJKKT4IxFwugRMgnxQLAJn3zg/edit?usp=sharing";

// Compatibilité universelle Firefox (browser.*) et Chrome (chrome.*)
const extAPI = typeof browser !== "undefined" && browser.runtime ? browser : chrome;

document.addEventListener("DOMContentLoaded", async () => {
  const sheetUrlInput = document.getElementById("sheetUrl");
  const syncBtn = document.getElementById("syncBtn");
  const statusEl = document.getElementById("status");
  const statsInfo = document.getElementById("statsInfo");
  const levelsCountEl = document.getElementById("levelsCount");
  const lastSyncTimeEl = document.getElementById("lastSyncTime");

  // Load stored settings
  const data = await extAPI.storage.local.get(["sheetUrl", "aredlCompletedLevels", "lastSync"]);
  
  if (data && data.sheetUrl) {
    sheetUrlInput.value = data.sheetUrl;
  } else {
    sheetUrlInput.value = DEFAULT_SHEET_URL;
  }

  if (data && data.aredlCompletedLevels) {
    displayStats(Object.keys(data.aredlCompletedLevels).length, data.lastSync);
  }

  syncBtn.addEventListener("click", async () => {
    const url = sheetUrlInput.value.trim();
    if (!url) {
      showStatus("Veuillez saisir une URL valide", "error");
      return;
    }

    syncBtn.disabled = true;
    showStatus("Synchronisation en cours...", "info");

    try {
      const sheetIdMatch = url.match(/\/d\/([a-zA-Z0-9-_]+)/);
      if (!sheetIdMatch) {
        throw new Error("L'URL du Google Spreadsheet n'est pas valide.");
      }

      const sheetId = sheetIdMatch[1];
      const gidMatch = url.match(/[?#&]gid=(\d+)/);
      const gid = gidMatch ? gidMatch[1] : "0";
      const csvUrl = `https://docs.google.com/spreadsheets/d/${sheetId}/gviz/tq?tqx=out:csv`;
      const htmlUrl = `https://docs.google.com/spreadsheets/d/${sheetId}/htmlview/sheet?gid=${gid}`;

      const [response, htmlResponse] = await Promise.all([
        fetch(csvUrl),
        fetch(htmlUrl).catch(() => null)
      ]);
      if (!response.ok) {
        throw new Error("Impossible de récupérer les données du spreadsheet. Assurez-vous qu'il est accessible.");
      }

      const csvText = await response.text();
      let htmlLinksMap = {};
      if (htmlResponse && htmlResponse.ok) {
        try {
          const htmlText = await htmlResponse.text();
          htmlLinksMap = parseSheetHtmlLinks(htmlText);
        } catch (e) {
          console.warn("Impossible d'extraire les liens HTML du spreadsheet :", e);
        }
      }
      const levelsMap = parseSheetCSV(csvText, htmlLinksMap);

      const count = Object.keys(levelsMap).length;
      const now = new Date().toLocaleString("fr-FR");

      await extAPI.storage.local.set({
        sheetUrl: url,
        aredlCompletedLevels: levelsMap,
        lastSync: now
      });

      // Transmettre le message aux tabs actifs s'ils sont sur aredl.net ou pointercrate.com
      try {
        const tabs = await extAPI.tabs.query({});
        for (const t of tabs) {
          if (t.id && t.url && (t.url.includes("aredl.net") || t.url.includes("pointercrate.com"))) {
            extAPI.tabs.sendMessage(t.id, { action: "RELOAD_STATS" }).catch(() => {});
          }
        }
      } catch (e) {
        console.warn("Impossible de notifier les onglets :", e);
      }

      displayStats(count, now);
      showStatus(`Succès ! ${count} niveaux synchronisés.`, "success");
    } catch (err) {
      console.error(err);
      showStatus(err.message || "Erreur lors de la synchronisation.", "error");
    } finally {
      syncBtn.disabled = false;
    }
  });

  function showStatus(msg, type) {
    statusEl.textContent = msg;
    statusEl.className = `status-msg ${type}`;
    statusEl.style.display = "block";
  }

  function displayStats(count, lastSync) {
    statsInfo.style.display = "flex";
    levelsCountEl.textContent = count;
    lastSyncTimeEl.textContent = lastSync || "Inconnu";
  }

  function extractSafeUrl(rawHref) {
    if (!rawHref) return "";
    try {
      let parsed = new URL(rawHref.trim());
      if (parsed.hostname.endsWith("google.com") && parsed.pathname === "/url") {
        const target = parsed.searchParams.get("q");
        if (!target) return "";
        parsed = new URL(target.trim());
      }
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return parsed.toString();
      }
    } catch (e) {
      return "";
    }
    return "";
  }

  function parseSheetHtmlLinks(htmlText) {
    const linksMap = {};
    if (!htmlText) return linksMap;

    const doc = new DOMParser().parseFromString(htmlText, "text/html");
    const rows = doc.querySelectorAll("tbody tr");
    let linkIdx = 9; // Colonne J par défaut

    for (const row of rows) {
      const cells = row.querySelectorAll("td");
      if (cells.length <= 1) continue;

      const rawName = (cells[1].textContent || "").trim();
      const lowerName = rawName.toLowerCase();

      if (lowerName === "name") {
        for (let c = 0; c < cells.length; c++) {
          if ((cells[c].textContent || "").trim().toLowerCase() === "link") {
            linkIdx = c;
            break;
          }
        }
        continue;
      }

      if (!rawName || lowerName === "moyenne" || lowerName === "top") continue;
      if (cells.length <= linkIdx) continue;

      const linkCell = cells[linkIdx];
      const anchor = linkCell.querySelector("a[href]");
      const candidate = anchor ? anchor.getAttribute("href") : (linkCell.textContent || "").trim();
      const safeUrl = extractSafeUrl(candidate);

      if (safeUrl) {
        linksMap[lowerName] = safeUrl;
      }
    }

    return linksMap;
  }

  // Simple CSV Parser adapté à la structure du Spreadsheet AREDL
  function parseSheetCSV(csvText, htmlLinksMap = {}) {
    const lines = parseCSVRows(csvText);
    if (lines.length < 3) return {};

    // Structure réelle du CSV :
    // Col 0: Rank/Top
    // Col 1: Name
    // Col 2: Attempts
    // Col 3: Worst Fail
    // Col 4: Enjoy
    // Col 5: Rating
    // Col 6: Note
    // Col 9: Link (colonne J)

    const nameIdx = 1;
    const attemptsIdx = 2;
    const worstFailIdx = 3;
    const enjoyIdx = 4;
    const ratingIdx = 5;
    const noteIdx = 6;
    const linkIdx = 9;

    const levelsMap = {};

    for (let i = 0; i < lines.length; i++) {
      const row = lines[i];
      if (!row || row.length <= nameIdx) continue;

      const rawName = row[nameIdx] ? row[nameIdx].trim() : "";
      if (!rawName || rawName.toLowerCase() === "name" || rawName.toLowerCase() === "moyenne" || rawName.toLowerCase() === "top") continue;

      const normalizedKey = rawName.toLowerCase().trim();

      const getVal = (idx) => {
        if (idx !== -1 && row[idx] !== undefined && row[idx] !== null && row[idx].trim() !== "") {
          return row[idx].trim();
        }
        return "-";
      };

      const htmlLink = htmlLinksMap[normalizedKey] || "";
      const csvRawLink = linkIdx < row.length && row[linkIdx] ? row[linkIdx].trim() : "";
      const link = htmlLink || extractSafeUrl(csvRawLink);

      levelsMap[normalizedKey] = {
        name: rawName,
        attempts: getVal(attemptsIdx),
        worstFail: getVal(worstFailIdx),
        enjoy: getVal(enjoyIdx),
        rating: getVal(ratingIdx),
        note: getVal(noteIdx),
        link
      };
    }

    return levelsMap;
  }

  // Robust CSV splitting handling quoted text
  function parseCSVRows(text) {
    const results = [];
    const lines = text.split(/\r?\n/);

    for (let line of lines) {
      if (!line.trim()) continue;
      const row = [];
      let insideQuote = false;
      let entry = "";

      for (let i = 0; i < line.length; i++) {
        const char = line[i];
        if (char === '"') {
          insideQuote = !insideQuote;
        } else if (char === ',' && !insideQuote) {
          row.push(entry.replace(/^"|"$/g, '').trim());
          entry = "";
        } else {
          entry += char;
        }
      }
      row.push(entry.replace(/^"|"$/g, '').trim());
      results.push(row);
    }
    return results;
  }
});
