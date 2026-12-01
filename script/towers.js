// Towers list (Eternal Towers of Hell and other Roblox obbies).
//
// Reuses the helpers in script.js (escapeHTML, parseRating, mixColors, buildVideoSection ...).
// Tower files live in data/towers/<name>.json and are listed in data/_towers.json.

// Boundaries of the list. Rank 1-50 is the main list, 51-100 the extended list, and
// everything after 100 is the legacy list, which shows "-" instead of a rank.
const TOWER_MAIN_END = 50;
const TOWER_EXTENDED_END = 100;

// A rating's whole number picks the tier (7.69 -> Remorseless). Same colors-and-blend idea as
// the extreme demon list; ratings below 6 or from 12 up show as a plain number.
const TOWER_TIERS = [
    { name: 'Intense', whole: 6, color: '#4b5159' },
    { name: 'Remorseless', whole: 7, color: '#ff6ffe' },
    { name: 'Insane', whole: 8, color: '#5c5cff' },
    { name: 'Extreme', whole: 9, color: '#6bb9ff' },
    { name: 'Terrifying', whole: 10, color: '#a4ffff' },
    { name: 'Catastrophic', whole: 11, color: '#f9f9f9' }
];

document.addEventListener('DOMContentLoaded', () => {
    if (document.body.getAttribute('data-page') === 'towers') initTowersPage();
});

/* ---------- Reading values ---------- */

const getTowerDifficulty = item => {
    const value = typeof item.diffRating === 'string' ? Number.parseFloat(item.diffRating) : item.diffRating;
    return isNumber(value) ? value : null;
};
const getTowerEnjoyment = item => (isNumber(item.enjoyment) ? item.enjoyment : null);
const getTowerSeconds = item => (isNumber(item.completionSeconds) ? item.completionSeconds : null);
// ISO dates (2026-10-23) sort correctly as numbers of days.
const getTowerDate = item => {
    const parsed = parseTowerDate(item.completionDate);
    return parsed ? Date.UTC(parsed.year, parsed.month - 1, parsed.day) / 86_400_000 : null;
};

const TOWER_SORTS = {
    'difficulty-desc': { read: getTowerDifficulty, direction: 'desc' },
    'difficulty-asc': { read: getTowerDifficulty, direction: 'asc' },
    'enjoyment-desc': { read: getTowerEnjoyment, direction: 'desc' },
    'enjoyment-asc': { read: getTowerEnjoyment, direction: 'asc' },
    'date-desc': { read: getTowerDate, direction: 'desc' },
    'date-asc': { read: getTowerDate, direction: 'asc' },
    'time-desc': { read: getTowerSeconds, direction: 'desc' },
    'time-asc': { read: getTowerSeconds, direction: 'asc' }
};
const TOWER_DEFAULT_SORT = 'difficulty-desc';

// Equal values go A-Z by name, in every sort and direction (same rule as the Discord post).
function sortTowers(towers, sortKey) {
    const { read, direction } = TOWER_SORTS[sortKey] ?? TOWER_SORTS[TOWER_DEFAULT_SORT];
    const factor = direction === 'asc' ? 1 : -1;
    const byName = (a, b) => NAME_COLLATOR.compare(String(a.name ?? ''), String(b.name ?? ''));

    return [...towers].sort((a, b) => {
        const left = read(a);
        const right = read(b);
        if (left === null && right === null) return byName(a, b);
        if (left === null) return 1;
        if (right === null) return -1;
        return (left - right) * factor || byName(a, b);
    });
}

/* ---------- Formatting ---------- */

function parseTowerDate(value) {
    const match = typeof value === 'string' ? value.match(/^(\d{4})-(\d{2})-(\d{2})$/) : null;
    if (!match) return null;
    const [year, month, day] = match.slice(1).map(Number);
    const check = new Date(Date.UTC(year, month - 1, day));
    const real = check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
    return real ? { year, month, day } : null;
}

// 2026-10-23 -> 10/23/26
function formatTowerDate(value) {
    const date = parseTowerDate(value);
    if (!date) return null;
    return [date.month, date.day, date.year % 100].map(part => String(part).padStart(2, '0')).join('/');
}

// 3723 -> 1h 2m 3s (zero parts are left out, 0 -> 0s)
function formatTowerDuration(totalSeconds) {
    if (!isNumber(totalSeconds) || totalSeconds < 0) return null;
    const whole = Math.floor(totalSeconds);
    const parts = [[Math.floor(whole / 3600), 'h'], [Math.floor((whole % 3600) / 60), 'm'], [whole % 60, 's']]
        .filter(([amount]) => amount > 0)
        .map(([amount, unit]) => `${amount}${unit}`);
    return parts.length ? parts.join(' ') : '0s';
}

function formatTowerEnjoyment(value) {
    return isNumber(value) ? String(Math.round(value * 100) / 100) : null;
}

/* ---------- Difficulty badge ---------- */

// Colors come from the code above, never from the data file.
function describeTowerDifficulty(raw) {
    const rating = parseRating(raw);
    if (!rating) return { text: String(raw ?? ''), color: null, ink: null, tier: null };

    const index = TOWER_TIERS.findIndex(tier => tier.whole === rating.whole);
    if (index === -1) return { text: rating.text, color: null, ink: null, tier: null };

    const tier = TOWER_TIERS[index];
    const next = TOWER_TIERS[index + 1];
    const color = next
        ? mixColors(tier.color, next.color, (rating.value - rating.whole) * DIFFICULTY_BLEND)
        : tier.color;
    return { text: rating.text, color, ink: readableInk(color), tier: tier.name };
}

function buildTowerDifficultyStat(item) {
    const difficulty = describeTowerDifficulty(item.diffRating);
    const value = difficulty.color
        ? `<span class="difficulty-badge" title="${escapeHTML(difficulty.tier)}" style="--tier-bg: ${difficulty.color}; --tier-ink: ${difficulty.ink}">${escapeHTML(difficulty.text)}</span>`
        : escapeHTML(difficulty.text);

    return `<div class="stat stat-difficulty">
                    <dt>Personal Difficulty</dt>
                    <dd${difficulty.color ? '' : ' class="stat-accent"'}>${value}</dd>
                </div>`;
}

/* ---------- Game, SCLP / rating ---------- */

function safeHttpUrl(value) {
    try {
        const url = new URL(String(value).trim());
        return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
    } catch {
        return null;
    }
}

function buildGameStat(item) {
    const acronym = typeof item.game === 'string' ? item.game.trim() : '';
    if (!acronym) return '';
    const href = safeHttpUrl(item.gameLink);
    const value = href
        ? `<a class="game-link" href="${escapeHTML(href)}" target="_blank" rel="noopener noreferrer">${escapeHTML(acronym)}</a>`
        : escapeHTML(acronym);
    return `<div class="stat">
                    <dt>Game</dt>
                    <dd>${value}</dd>
                </div>`;
}

// The coloured pill for a rating like 8.69 (same tier colours as the personal difficulty).
function buildRatingBadge(text) {
    const rating = describeTowerDifficulty(text);
    return rating.color
        ? `<span class="difficulty-badge" title="${escapeHTML(rating.tier)}" style="--tier-bg: ${rating.color}; --tier-ink: ${rating.ink}">${escapeHTML(rating.text)}</span>`
        : escapeHTML(rating.text);
}

// The rating typed in by hand is shown right away. updateSclp then looks the tower up on SCLP
// and, when it is listed there, shows that value instead (it is the live one).
function buildSclpStat(item) {
    const manual = item.rating === undefined || item.rating === null ? '' : String(item.rating).trim();
    const lookupName = (typeof item.sclp === 'string' && item.sclp.trim()) || String(item.name ?? '');
    return `<div class="stat stat-sclp"${manual ? '' : ' hidden'}>
                    <dt>SCLP / In-game Rating</dt>
                    <dd data-sclp-name="${escapeHTML(lookupName)}">${manual ? buildRatingBadge(manual) : ''}</dd>
                </div>`;
}

const sclpAnswers = new Map();

async function lookUpSclp(name) {
    if (sclpAnswers.has(name)) return sclpAnswers.get(name);
    if (typeof WORKER_URL !== 'string' || !/^https?:\/\//.test(WORKER_URL)) return null;
    let rating = null;
    try {
        const response = await fetch(`${WORKER_URL.replace(/\/+$/, '')}/sclp?name=${encodeURIComponent(name)}`);
        const data = response.ok ? await response.json() : null;
        rating = data && data.found && /^\d{1,3}(\.\d{1,2})?$/.test(String(data.rating)) ? String(data.rating) : null;
        // Only remember real answers, so a hiccup is retried the next time the tower is opened.
        if (response.ok) sclpAnswers.set(name, rating);
    } catch {
        // offline or the service is down: the stored rating (if any) stays
    }
    return rating;
}

async function updateSclp(container) {
    const stat = container.querySelector('.stat-sclp');
    const cell = stat?.querySelector('dd');
    if (!cell) return;

    const rating = await lookUpSclp(cell.dataset.sclpName);
    // The reader may have opened another tower while this was loading.
    if (rating === null || !cell.isConnected) return;
    cell.innerHTML = buildRatingBadge(rating);
    cell.title = 'From SCLP';
    stat.hidden = false;
}

/* ---------- Preview ---------- */

function buildEnjoymentSection(item) {
    const text = formatTowerEnjoyment(item.enjoyment);
    if (text === null) return '';
    return `
            <section class="preview-score" aria-label="Enjoyment">
                <div class="score-overall">
                    <div>
                        <h3 class="preview-label">Enjoyment</h3>
                        <p class="score-number">${text}<span class="score-max">/10</span></p>
                    </div>
                </div>
            </section>`;
}

function buildTowerStats(item) {
    const time = formatTowerDuration(item.completionSeconds);
    const date = formatTowerDate(item.completionDate);
    return [
        buildTowerDifficultyStat(item),
        buildSclpStat(item),
        buildGameStat(item),
        // A missing time or date shows a dash, so it is clear nothing was recorded.
        `<div class="stat"><dt>Completion Time</dt><dd>${escapeHTML(time ?? '-')}</dd></div>`,
        `<div class="stat"><dt>Completion Date</dt><dd>${escapeHTML(date ?? '-')}</dd></div>`
    ].filter(Boolean).join('\n                ');
}

function towerTitle(item) {
    const acronym = typeof item.acronym === 'string' ? item.acronym.trim() : '';
    return acronym ? `${item.name} (${acronym})` : String(item.name ?? '');
}

function updateTowerPreview(item, rankDisplay, rankLabel) {
    const container = document.getElementById('preview-content');
    if (!container) return;

    container.innerHTML = `
        <article class="preview-card">
            <header class="preview-header">
                <h2 class="preview-title">
                    <span class="preview-rank" aria-hidden="true">${rankDisplay}</span>
                    <span class="sr-only">${rankLabel}:</span>${escapeHTML(towerTitle(item))}
                </h2>
            </header>
            ${buildCommentsSection(item)}
            ${buildVideoSection(item)}
            ${buildEnjoymentSection(item)}
            <dl class="preview-stats">
                ${buildTowerStats(item)}
            </dl>
        </article>
    `;
    if (typeof updateSclp === 'function') updateSclp(container);
}

/* ---------- List ---------- */

function towerRankText(rank) {
    return rank <= TOWER_EXTENDED_END ? `#${rank}` : '-';
}

function renderTowerList(towers, ranks, container, sortKey, query = '') {
    container.innerHTML = '';
    const needle = normalizeText(query);
    // The dividers only mean something in the ranked order, with nothing filtered out.
    const showMarkers = sortKey === 'difficulty-desc' && !needle;
    let shown = 0;
    let lastRank = 0;

    const marker = text => {
        const li = document.createElement('li');
        li.className = 'list-marker';
        li.textContent = text;
        return li;
    };

    sortTowers(towers, sortKey).forEach(item => {
        if (needle && !normalizeText(`${item.name} ${item.acronym ?? ''}`).includes(needle)) return;
        shown++;

        const rank = ranks.get(item);
        if (showMarkers) {
            if (lastRank <= TOWER_MAIN_END && rank > TOWER_MAIN_END) container.appendChild(marker('Extended List'));
            if (lastRank <= TOWER_EXTENDED_END && rank > TOWER_EXTENDED_END) container.appendChild(marker('Legacy List'));
        }
        lastRank = rank;

        const rankDisplay = towerRankText(rank);
        const rankLabel = rank <= TOWER_EXTENDED_END ? `Rank ${rank}` : 'Legacy list';

        const li = document.createElement('li');
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'ranking-item';
        if (item === selectedItem) button.setAttribute('aria-current', 'true');
        button.innerHTML = `
            <span class="rank-badge" aria-hidden="true">${rankDisplay}</span>
            <span class="sr-only">${rankLabel}:</span>
            <span class="level-name">${escapeHTML(towerTitle(item))}</span>
        `;
        button.addEventListener('click', () => {
            selectedItem = item;
            container.querySelectorAll('.ranking-item[aria-current]').forEach(el => el.removeAttribute('aria-current'));
            button.setAttribute('aria-current', 'true');
            updateTowerPreview(item, rankDisplay, rankLabel);
            if (window.matchMedia('(max-width: 767px)').matches) {
                const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
                document.getElementById('preview-content')
                    .scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
            }
        });
        li.appendChild(button);
        container.appendChild(li);
    });

    if (shown === 0) {
        const empty = document.createElement('li');
        empty.className = 'list-empty';
        empty.textContent = needle ? 'No towers match your search.' : 'No towers yet.';
        container.appendChild(empty);
    }

    const status = document.getElementById('results-status');
    if (status) status.textContent = needle ? `Showing ${shown} of ${towers.length} towers` : '';
}

/* ---------- Loading ---------- */

async function fetchTower(file) {
    const path = file.endsWith('.json') ? file : `${file}.json`;
    const response = await fetch(`../data/towers/${path}`);
    if (!response.ok) throw new Error(`Could not load tower file: ${path}`);
    return response.json();
}

async function initTowersPage() {
    const listFile = '../data/_towers.json';

    try {
        const response = await fetch(listFile);
        if (!response.ok) throw new Error(`Could not locate index list: ${listFile}`);
        const fileNames = await response.json();

        // One missing or broken tower file shouldn't take the whole list down.
        const results = await Promise.allSettled(fileNames.map(fetchTower));
        const towers = [];
        results.forEach(result => {
            if (result.status === 'fulfilled') towers.push(result.value);
            else console.warn(result.reason);
        });

        const container = document.getElementById('ranking-list');
        const sortSelect = document.getElementById('sort-select');
        const searchInput = document.getElementById('level-search');

        // Ranks always follow difficulty, whatever the list is sorted by.
        const ranks = new Map(sortTowers(towers, 'difficulty-desc').map((item, index) => [item, index + 1]));
        let sortKey = sortSelect && TOWER_SORTS[sortSelect.value] ? sortSelect.value : TOWER_DEFAULT_SORT;
        let query = '';
        const refresh = () => renderTowerList(towers, ranks, container, sortKey, query);
        refresh();

        sortSelect?.addEventListener('change', event => { sortKey = event.target.value; refresh(); });
        searchInput?.addEventListener('input', event => { query = event.target.value; refresh(); });
    } catch (error) {
        console.error('Initialization Error:', error);
    }
}
