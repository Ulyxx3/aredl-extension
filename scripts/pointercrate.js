(function() {
  const extAPI = typeof browser !== "undefined" && browser.runtime ? browser : chrome;
  console.log("[Pointercrate Extension] Initialisation");

  const USER_NAME = "Ulyxx3";
  const USER_NATIONALITY = "FR";
  const USER_NATIONALITY_NAME = "France";
  const USER_CONTINENT = "Europe";
  const DEMONS_CACHE_KEY = "pc_ext_all_demons_v1";
  const DEMONS_CACHE_TTL_MS = 10 * 60 * 1000;

  let completedLevelsMap = {};
  let listInfoPromise = null;
  let allDemonsPromise = null;
  const rankEstimateCache = new Map();
  let latestStats = null;
  let lastComputedKey = null;
  let isSettingUpStatsViewer = false;

  function getActiveList() {
    return window.location.pathname.startsWith("/ratedplus") ? "ratedplus" : "demonlist";
  }

  function isIndividualStatsViewer() {
    return (
      window.location.pathname.includes("/statsviewer") &&
      !window.location.pathname.includes("/nations")
    );
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function normalizeName(name) {
    if (!name) return "";
    return name
      .toLowerCase()
      .replace(/\s*\([^)]*\)/g, "")
      .trim();
  }

  function stripClanTag(name) {
    return (name || "").replace(/^\[[^\]]+\]\s*/, "").trim().toLowerCase();
  }

  function matchesCreatorHint(demon, hint) {
    if (!hint) return false;
    const pubRaw = (demon.publisher && demon.publisher.name ? demon.publisher.name : "").trim().toLowerCase();
    const verRaw = (demon.verifier && demon.verifier.name ? demon.verifier.name : "").trim().toLowerCase();
    const pubClean = stripClanTag(pubRaw);
    const verClean = stripClanTag(verRaw);
    return (
      (pubClean && (pubClean === hint || pubClean.includes(hint))) ||
      (verClean && (verClean === hint || verClean.includes(hint))) ||
      (pubRaw && pubRaw.includes(hint)) ||
      (verRaw && verRaw.includes(hint))
    );
  }

  // 🧮 FORMULE OFFICIELLE EXACTE DE DEMONTHEORIZER / POINTERCRATE (2024 onwards)
  function calculateDemonPoints(position, progress = 100, requirement = 100) {
    if (!position || position > 150 || position < 1) return 0;
    if (progress > 100) progress = 100;
    if (progress < requirement && progress < 100) return 0;

    let score = 0;
    if (56 <= position && position <= 150) {
      score = 1.039035131 * ((185.7 * Math.exp(-0.02715 * position)) + 14.84);
    } else if (36 <= position && position <= 55) {
      score = 1.0371139743 * ((212.61 * Math.pow(1.036, (1 - position))) + 25.071);
    } else if (21 <= position && position <= 35) {
      score = ((250 - 83.389) * Math.pow(1.0099685, (2 - position)) - 31.152) * 1.0371139743;
    } else if (4 <= position && position <= 20) {
      score = ((326.1 * Math.exp(-0.0871 * position)) + 51.09) * 1.037117142;
    } else if (1 <= position && position <= 3) {
      score = (-18.2899079915 * position) + 368.2899079915;
    }

    if (progress !== 100) {
      score = (score * Math.pow(5, ((progress - requirement) / (100 - requirement)))) / 10;
    }

    return score;
  }

  async function loadStoredStats() {
    try {
      const result = await extAPI.storage.local.get(["aredlCompletedLevels"]);
      if (result && result.aredlCompletedLevels) {
        completedLevelsMap = result.aredlCompletedLevels;
        lastComputedKey = null;
        latestStats = null;
        runEnhancements();
      }
    } catch (e) {
      console.error("[Pointercrate Extension] Erreur chargement stats :", e);
    }
  }

  extAPI.runtime.onMessage.addListener((request) => {
    if (request && request.action === "RELOAD_STATS") {
      rankEstimateCache.clear();
      loadStoredStats();
    }
  });

  function fetchListInformation() {
    if (listInfoPromise) return listInfoPromise;
    listInfoPromise = fetch("https://pointercrate.com/api/v1/list_information/")
      .then((res) => (res.ok ? res.json() : null))
      .then((payload) => {
        const info = payload && payload.data ? payload.data : payload;
        return {
          list_size: Number(info && info.list_size) || 75,
          extended_list_size: Number(info && info.extended_list_size) || 150
        };
      })
      .catch((err) => {
        console.warn("[Pointercrate Extension] Erreur list_information, fallback 75/150:", err);
        return { list_size: 75, extended_list_size: 150 };
      });
    return listInfoPromise;
  }

  async function fetchDemonsPage(after) {
    const res = await fetch(`https://pointercrate.com/api/v2/demons/listed/?limit=100&after=${after}`);
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} on demons/listed after=${after}`);
    }
    return res.json();
  }

  async function fetchAllPointercrateDemons() {
    try {
      const rawCached = sessionStorage.getItem(DEMONS_CACHE_KEY);
      if (rawCached) {
        const parsed = JSON.parse(rawCached);
        if (parsed && Array.isArray(parsed.demons) && Date.now() - parsed.timestamp < DEMONS_CACHE_TTL_MS) {
          return parsed.demons;
        }
      }
    } catch (e) {
      // sessionStorage unavailable or corrupted
    }

    if (allDemonsPromise) return allDemonsPromise;

    allDemonsPromise = (async () => {
      try {
        const initialOffsets = [0, 100, 200, 300, 400, 500, 600, 700];
        const pages = await Promise.all(
          initialOffsets.map((offset) => fetchDemonsPage(offset).catch(() => []))
        );

        const byId = new Map();
        let lastNonEmptyPage = [];
        for (const page of pages) {
          if (Array.isArray(page) && page.length > 0) {
            lastNonEmptyPage = page;
            for (const d of page) {
              if (d && d.id != null) byId.set(d.id, d);
            }
          }
        }

        // Continue sequentially if the list has grown past 800 demons
        while (lastNonEmptyPage.length >= 100) {
          const nextAfter = lastNonEmptyPage[lastNonEmptyPage.length - 1].position;
          const nextPage = await fetchDemonsPage(nextAfter).catch(() => []);
          if (!Array.isArray(nextPage) || nextPage.length === 0) break;
          for (const d of nextPage) {
            if (d && d.id != null) byId.set(d.id, d);
          }
          lastNonEmptyPage = nextPage;
          if (nextPage.length < 100) break;
        }

        const allDemons = Array.from(byId.values()).sort((a, b) => a.position - b.position);
        if (allDemons.length > 0) {
          try {
            sessionStorage.setItem(
              DEMONS_CACHE_KEY,
              JSON.stringify({ timestamp: Date.now(), demons: allDemons })
            );
          } catch (e) {
            // ignore storage quota errors
          }
          return allDemons;
        }
      } catch (e) {
        console.error("[Pointercrate Extension] Erreur récupération complète des démons :", e);
      }
      allDemonsPromise = null;
      return [];
    })();

    return allDemonsPromise;
  }

  function matchCompletedDemons(completedMap, allDemons, activeList, listInfo) {
    const getPos = (d) => (activeList === "demonlist" ? d.rated_position : d.position);
    const eligible = (
      activeList === "demonlist"
        ? allDemons.filter((d) => d.rated_position != null)
        : allDemons.slice()
    ).sort((a, b) => getPos(a) - getPos(b));

    const byExactName = new Map();
    const byLowerName = new Map();

    for (const d of eligible) {
      const exactKey = (d.name || "").trim();
      const lowerKey = exactKey.toLowerCase();
      if (!exactKey) continue;

      if (!byExactName.has(exactKey)) byExactName.set(exactKey, []);
      byExactName.get(exactKey).push(d);

      if (!byLowerName.has(lowerKey)) byLowerName.set(lowerKey, []);
      byLowerName.get(lowerKey).push(d);
    }

    const matchedIds = new Set();
    const mainDemons = [];
    const extendedDemons = [];
    const legacyDemons = [];
    const allDemonsProcessed = [];
    let totalPoints = 0;

    for (const [key, entry] of Object.entries(completedMap)) {
      const rawName = (entry && entry.name ? entry.name : key).trim();
      if (!rawName) continue;

      let matched = null;
      const parenMatch = rawName.match(/^(.+?)\s*\(([^)]+)\)\s*$/);

      if (parenMatch) {
        const directLower = byLowerName.get(rawName.toLowerCase());
        if (directLower && directLower.length > 0) {
          matched = directLower[0];
        } else {
          const baseLower = parenMatch[1].trim().toLowerCase();
          const creatorHint = parenMatch[2].trim().toLowerCase();
          const candidates = byLowerName.get(baseLower) || [];
          matched = candidates.find((d) => matchesCreatorHint(d, creatorHint)) || null;
        }
      } else {
        const exactMatches = byExactName.get(rawName);
        if (exactMatches && exactMatches.length > 0) {
          matched = exactMatches[0];
        } else {
          const lowerMatches = byLowerName.get(rawName.toLowerCase());
          if (lowerMatches && lowerMatches.length > 0) {
            matched = lowerMatches[0];
          }
        }
      }

      if (!matched || matchedIds.has(matched.id)) continue;
      matchedIds.add(matched.id);

      const pos = getPos(matched);
      const isMain = pos <= listInfo.list_size;
      const isExtended = pos > listInfo.list_size && pos <= listInfo.extended_list_size;
      const isLegacy = pos > listInfo.extended_list_size;
      const points = pos <= listInfo.extended_list_size
        ? calculateDemonPoints(pos, 100, matched.requirement || 100)
        : 0;

      const rawLink = entry && typeof entry.link === "string" ? entry.link.trim() : "";
      const demonData = {
        id: matched.id,
        name: matched.name,
        position: pos,
        points,
        isMain,
        isExtended,
        isLegacy,
        link: /^https?:\/\//i.test(rawLink) ? rawLink : null
      };

      allDemonsProcessed.push(demonData);
      if (isMain) {
        mainDemons.push(demonData);
      } else if (isExtended) {
        extendedDemons.push(demonData);
      } else {
        legacyDemons.push(demonData);
      }
      totalPoints += points;
    }

    const sortedByPosition = [...allDemonsProcessed].sort((a, b) => a.position - b.position);
    const hardestDemon = sortedByPosition.length > 0 ? sortedByPosition[0] : null;

    return {
      totalPoints,
      mainDemons,
      extendedDemons,
      legacyDemons,
      allDemonsProcessed,
      hardestDemon
    };
  }

  async function fetchRankingPage(activeList, offset) {
    const res = await fetch(
      `https://pointercrate.com/api/v1/players/ranking/?list=${activeList}&limit=100&after=${offset}`
    );
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} on players/ranking after=${offset}`);
    }
    return res.json();
  }

  function estimateRankOnPointercrate(totalPoints, activeList) {
    if (!totalPoints || totalPoints <= 0) return Promise.resolve(null);

    const cacheKey = `${activeList}:${totalPoints.toFixed(6)}`;
    if (rankEstimateCache.has(cacheKey)) {
      return rankEstimateCache.get(cacheKey);
    }

    const promise = (async () => {
      try {
        const target = Math.round(totalPoints * 1e6);
        const scoreOf = (p) => Math.round((p && p.score ? p.score : 0) * 1e6);

        let lo = 0;
        let hi = 45;
        let bestAbovePage = null;
        let lastLowerPage = null;

        while (hi <= 500) {
          const probe = await fetchRankingPage(activeList, hi * 100);
          if (!Array.isArray(probe) || probe.length === 0) {
            break;
          }
          if (scoreOf(probe[probe.length - 1]) <= target) {
            break;
          }
          lastLowerPage = { offset: hi * 100, page: probe };
          lo = hi + 1;
          if (hi === 500) {
            hi = 501;
            break;
          }
          hi = Math.min(hi * 2, 500);
        }

        while (lo <= hi) {
          const mid = Math.floor((lo + hi) / 2);
          const page = await fetchRankingPage(activeList, mid * 100);

          if (!Array.isArray(page) || page.length === 0) {
            hi = mid - 1;
            continue;
          }

          if (scoreOf(page[0]) <= target) {
            if (mid === 0) {
              return page[0].rank || 1;
            }
            bestAbovePage = { offset: mid * 100, page };
            hi = mid - 1;
          } else if (scoreOf(page[page.length - 1]) > target) {
            lastLowerPage = { offset: mid * 100, page };
            lo = mid + 1;
          } else {
            for (let i = 0; i < page.length; i++) {
              if (scoreOf(page[i]) <= target) {
                return page[i].rank || (mid * 100 + i + 1);
              }
            }
            break;
          }
        }

        if (bestAbovePage) {
          return bestAbovePage.page[0].rank || (bestAbovePage.offset + 1);
        }
        if (lastLowerPage) {
          return lastLowerPage.offset + lastLowerPage.page.length + 1;
        }
      } catch (e) {
        console.warn("[Pointercrate Extension] Erreur estimation du rang:", e);
      }
      return null;
    })();

    rankEstimateCache.set(cacheKey, promise);
    return promise;
  }

  // 1. SURLIGNAGE DEMONLIST PRINCIPALE
  function highlightCompletedDemonsInDemonlist() {
    if (window.location.href.includes("statsviewer")) return;
    if (Object.keys(completedLevelsMap).length === 0) return;

    const headers = document.querySelectorAll('h1, h2, h3, h4, h5');

    headers.forEach(h => {
      const text = h.innerText ? h.innerText.trim() : "";
      if (!text || text.length > 70) return;

      const match = text.match(/^#(\d+)\s*(?:–|-|\.)?\s*([^\n\r]+)$/);
      if (!match) return;

      const levelName = match[2].trim();
      const normName = normalizeName(levelName);

      const card = h.closest('.panel, .entry, div, li, a') || h.parentElement;

      if (completedLevelsMap[normName]) {
        if (card) card.classList.add('pointercrate-completed-demon');

        const allBadges = (card || h).querySelectorAll('.pointercrate-completed-badge');
        if (allBadges.length === 0) {
          const badge = document.createElement('span');
          badge.className = 'pointercrate-completed-badge';
          badge.textContent = '✔ GG';
          h.appendChild(badge);
        } else if (allBadges.length > 1) {
          for (let i = 1; i < allBadges.length; i++) {
            allBadges[i].remove();
          }
        }
      }
    });
  }

  // 2. STATS VIEWER
  async function setupStatsViewer() {
    if (!isIndividualStatsViewer()) return;
    if (Object.keys(completedLevelsMap).length === 0) return;

    const activeList = getActiveList();
    const computeKey = `${activeList}:${Object.keys(completedLevelsMap).length}`;

    if (latestStats && lastComputedKey === computeKey) {
      injectUserInSelectionList(latestStats);
      bindSearchFilter();
      return;
    }

    if (isSettingUpStatsViewer) return;
    isSettingUpStatsViewer = true;

    try {
      const [listInfo, allDemons] = await Promise.all([
        fetchListInformation(),
        fetchAllPointercrateDemons()
      ]);

      if (!allDemons || allDemons.length === 0) return;

      const matched = matchCompletedDemons(completedLevelsMap, allDemons, activeList, listInfo);
      const estimatedRank = await estimateRankOnPointercrate(matched.totalPoints, activeList);

      latestStats = {
        activeList,
        rank: estimatedRank,
        score: matched.totalPoints,
        hardestDemon: matched.hardestDemon,
        mainCount: matched.mainDemons.length,
        extendedCount: matched.extendedDemons.length,
        legacyCount: matched.legacyDemons.length,
        mainDemons: matched.mainDemons,
        extendedDemons: matched.extendedDemons,
        legacyDemons: matched.legacyDemons,
        allDemons: matched.allDemonsProcessed
      };
      lastComputedKey = computeKey;

      injectUserInSelectionList(latestStats);
      bindSearchFilter();
    } finally {
      isSettingUpStatsViewer = false;
    }
  }

  function getStatsViewerFilters() {
    const nationInput = document.querySelector('#statsviewer > h2 .dropdown-menu input');
    const nationVal = nationInput
      ? (nationInput.value || nationInput.dataset.default || "International").trim().toLowerCase()
      : "international";

    const continentInput = document.querySelector('#continent-dropdown input');
    const continentVal = continentInput
      ? (continentInput.value || continentInput.dataset.default || "All").trim().toLowerCase()
      : "all";

    const searchInput = document.querySelector('#stats-viewer-pagination input');
    const searchVal = searchInput ? searchInput.value.trim().toLowerCase() : "";

    return { nationVal, continentVal, searchVal };
  }

  function matchesActiveFilters(filters) {
    const nationOk =
      filters.nationVal === "" ||
      filters.nationVal === "international" ||
      filters.nationVal === USER_NATIONALITY_NAME.toLowerCase() ||
      filters.nationVal === USER_NATIONALITY.toLowerCase();

    const continentOk =
      filters.continentVal === "" ||
      filters.continentVal === "all" ||
      filters.continentVal === USER_CONTINENT.toLowerCase();

    const searchOk =
      filters.searchVal === "" ||
      USER_NAME.toLowerCase().includes(filters.searchVal);

    return nationOk && continentOk && searchOk;
  }

  function parseListItemStats(li) {
    const rankEl = li.querySelector('b');
    const scoreEl = li.querySelector('i');
    const rankMatch = rankEl ? rankEl.textContent.match(/#(\d+)/) : null;
    const scoreVal = scoreEl ? parseFloat(scoreEl.textContent) : NaN;
    return {
      rank: rankMatch ? parseInt(rankMatch[1], 10) : null,
      score: Number.isFinite(scoreVal) ? scoreVal : 0
    };
  }

  // 3. INJECTION DANS UL.SELECTION-LIST (EXACT NATIVE LI FORMAT)
  function injectUserInSelectionList(stats) {
    if (!stats) return;
    const selectionList = document.querySelector('ul.selection-list');
    if (!selectionList) return;

    const existingLi = document.getElementById('pointercrate-user-item-ulyxx3');
    const filters = getStatsViewerFilters();

    if (!matchesActiveFilters(filters)) {
      if (existingLi) existingLi.remove();
      return;
    }

    const realChildren = Array.from(selectionList.children).filter(
      (child) => child.id !== 'pointercrate-user-item-ulyxx3'
    );

    if (filters.searchVal === "") {
      if (realChildren.length === 0) return;

      const first = parseListItemStats(realChildren[0]);
      const last = parseListItemStats(realChildren[realChildren.length - 1]);

      const inLowerBound =
        stats.score >= last.score ||
        realChildren.length < 50 ||
        (stats.rank !== null && last.rank !== null && stats.rank <= last.rank);

      const inUpperBound =
        stats.score <= first.score ||
        first.rank === 1 ||
        (stats.rank !== null && first.rank !== null && stats.rank >= first.rank);

      if (!(inLowerBound && inUpperBound)) {
        if (existingLi) existingLi.remove();
        return;
      }
    }

    if (!selectionList.getAttribute('data-ulyxx-delegated')) {
      selectionList.setAttribute('data-ulyxx-delegated', 'true');
      selectionList.addEventListener('click', (e) => {
        const clickedLi = e.target.closest('li');
        if (!clickedLi || clickedLi.id === 'pointercrate-user-item-ulyxx3') return;
        const userItem = document.getElementById('pointercrate-user-item-ulyxx3');
        if (userItem) {
          userItem.classList.remove('selected', 'active');
        }
      });
    }

    let userLi = existingLi;
    const rankPart = stats.rank !== null ? `<b>#${stats.rank} </b>` : "";
    const desiredHtml = `<span class="flag-icon" title="${USER_NATIONALITY_NAME}" style="background-image: url(&quot;/static/demonlist/images/flags/${USER_NATIONALITY.toLowerCase()}.svg&quot;);"></span> ${rankPart}${escapeHtml(USER_NAME)}<i>${stats.score.toFixed(2)}</i>`;

    if (!userLi) {
      userLi = document.createElement('li');
      userLi.id = 'pointercrate-user-item-ulyxx3';
      userLi.className = 'white hover';
      userLi.setAttribute('data-id', 'custom-ulyxx3');
      userLi.setAttribute('data-name', USER_NAME.toLowerCase());
      userLi.innerHTML = desiredHtml;

      userLi.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();

        selectionList.querySelectorAll('li').forEach(li => {
          li.classList.remove('selected', 'active');
        });
        userLi.classList.add('selected');

        if (latestStats) {
          renderIntoViewerContent(latestStats);
        }
      });
    } else if (userLi.innerHTML !== desiredHtml) {
      userLi.innerHTML = desiredHtml;
    }

    if (stats.rank !== null) {
      userLi.setAttribute('data-rank', String(stats.rank));
    } else {
      userLi.removeAttribute('data-rank');
    }

    insertUserAtCorrectRank(selectionList, userLi, stats);

    if (userLi.classList.contains('selected')) {
      renderIntoViewerContent(stats);
    }
  }

  function insertUserAtCorrectRank(list, item, stats) {
    const children = Array.from(list.children).filter((child) => child !== item);
    let targetBeforeNode = null;
    const userScoreFixed = stats.score.toFixed(2);

    for (const child of children) {
      const childStats = parseListItemStats(child);
      if (childStats.score < stats.score) {
        targetBeforeNode = child;
        break;
      }
      if (
        childStats.score.toFixed(2) === userScoreFixed &&
        stats.rank !== null &&
        childStats.rank !== null &&
        childStats.rank >= stats.rank
      ) {
        targetBeforeNode = child;
        break;
      }
    }

    if (targetBeforeNode) {
      if (item.parentElement !== list || item.nextElementSibling !== targetBeforeNode) {
        list.insertBefore(item, targetBeforeNode);
      }
    } else {
      if (item.parentElement !== list || item.nextElementSibling !== null) {
        list.appendChild(item);
      }
    }
  }

  function bindSearchFilter() {
    const searchInput = document.querySelector('#stats-viewer-pagination input');
    if (!searchInput) return;

    if (searchInput.getAttribute('data-ulyxx-bound')) return;
    searchInput.setAttribute('data-ulyxx-bound', 'true');

    searchInput.addEventListener('input', () => {
      if (latestStats) {
        injectUserInSelectionList(latestStats);
        setTimeout(() => {
          if (latestStats) injectUserInSelectionList(latestStats);
        }, 350);
      }
    });
  }

  function formatDemonHtml(demon, activeList, dontStyle = false, useCustomLink = false) {
    const customUrl = useCustomLink && demon.link && /^https?:\/\//i.test(demon.link)
      ? demon.link
      : null;
    const url = customUrl || `/${activeList}/permalink/${demon.id}/`;
    const attrs = customUrl ? ' target="_blank" rel="noopener noreferrer"' : "";
    const link = `<a href="${escapeHtml(url)}"${attrs}>${escapeHtml(demon.name)}</a>`;
    if (dontStyle) return `<span>${link}</span>`;
    if (demon.isMain) return `<b>${link}</b>`;
    if (demon.isExtended) return `<span>${link}</span>`;
    return `<i style="opacity: 0.5;">${link}</i>`;
  }

  // 4. RENDU AVEC LA STRUCTURE ET TYPOGRAPHIE 100% NATIVE DE POINTERCRATE
  function renderIntoViewerContent(stats) {
    const viewerContent = document.querySelector('div.viewer-content');
    if (!viewerContent) return;

    viewerContent.style.display = 'block';
    const viewerWelcome = document.querySelector('.viewer-welcome');
    if (viewerWelcome) viewerWelcome.style.display = 'none';

    const playerNameEl = document.getElementById('player-name');
    if (playerNameEl) {
      playerNameEl.innerHTML = `<span class="flag-icon" title="${USER_NATIONALITY_NAME}" style="background-image: url(&quot;/static/demonlist/images/flags/${USER_NATIONALITY.toLowerCase()}.svg&quot;);"></span><span style="padding: 0 8px;">${escapeHtml(USER_NAME)}</span><span></span>`;
    }

    const rankEl = document.getElementById('rank');
    if (rankEl) rankEl.textContent = stats.rank !== null ? String(stats.rank) : "-";

    const scoreEl = document.getElementById('score');
    if (scoreEl) scoreEl.textContent = stats.score.toFixed(2);

    const statsEl = document.getElementById('stats');
    if (statsEl) {
      statsEl.textContent = `${stats.mainCount} Main, ${stats.extendedCount} Extended, ${stats.legacyCount} Legacy`;
    }

    const hardestEl = document.getElementById('hardest');
    if (hardestEl) {
      hardestEl.innerHTML = stats.hardestDemon
        ? formatDemonHtml(stats.hardestDemon, stats.activeList, false, false)
        : "None";
    }

    const beatenEl = document.getElementById('beaten');
    if (beatenEl) {
      const alphabetical = [...stats.allDemons].sort((a, b) => a.name.localeCompare(b.name));
      beatenEl.innerHTML = alphabetical.length > 0
        ? alphabetical.map((d) => formatDemonHtml(d, stats.activeList, false, true)).join(' - ')
        : "None";
    }

    const renderTierList = (el, demons) => {
      if (!el) return;
      const byPos = [...demons].sort((a, b) => a.position - b.position);
      el.innerHTML = byPos.length > 0
        ? byPos.map((d) => formatDemonHtml(d, stats.activeList, true, true)).join(' - ')
        : "None";
    };

    renderTierList(document.getElementById('main-beaten'), stats.mainDemons);
    renderTierList(document.getElementById('extended-beaten'), stats.extendedDemons);
    renderTierList(document.getElementById('legacy-beaten'), stats.legacyDemons);

    for (const id of ['created', 'published', 'verified', 'progress']) {
      const el = document.getElementById(id);
      if (el) el.textContent = "None";
    }
  }

  function runEnhancements() {
    highlightCompletedDemonsInDemonlist();
    setupStatsViewer();
  }

  let debounceTimer = null;
  const observer = new MutationObserver(() => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(runEnhancements, 80);
  });

  observer.observe(document.body, {
    childList: true,
    subtree: true
  });

  loadStoredStats();
})();
