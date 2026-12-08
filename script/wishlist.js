// To Do List page: goals with progress, and checklists of levels.
// Everyone can read the page. Changing anything needs the authenticator code (same login as the
// Add pages), and the Worker checks it again on every save, so ticking a box here as a visitor does nothing.
(() => {
    'use strict';

    const SESSION_KEY = 'addLevelSession';
    const LIMITS = { goals: 200, checklists: 40, items: 600 };

    // Whole-number tiers a "top N" goal can require (14 = Excruciating and up).
    const TIER_CHOICES = DIFFICULTY_TIERS.map((tier, index) => ({ name: tier.name, min: index + 1 })).slice(5);

    const $ = id => document.getElementById(id);
    const els = {
        tabGoals: $('tab-goals'),
        tabLists: $('tab-checklists'),
        nav: $('wish-nav'),
        search: $('wish-search'),
        searchInput: $('wish-search-input'),
        main: $('wish-main'),
        mode: $('wish-mode'),
        edit: $('wish-edit'),
        save: $('wish-save'),
        discard: $('wish-discard'),
        lock: $('wish-lock'),
        unlock: $('wish-unlock'),
        code: $('wish-code'),
        unlockButton: $('wish-unlock-button'),
        status: $('wish-status')
    };

    const state = {
        data: { goals: [], checklists: [] },   // what is on screen
        saved: '',                              // JSON of the last loaded or saved copy, to spot changes
        publicCopy: null,                       // what visitors see, to go back to when locking
        blob: null,
        session: null,
        editing: false,
        busy: false,
        tab: 'goals',
        section: '*',
        listId: null,
        query: '',
        open: new Set(),
        levels: null,                           // loaded only when an automatic goal needs it
        levelsLoading: false
    };
    let expiryTimer = null;

    /* ---------- Small helpers ---------- */

    const esc = escapeHTML;
    const clone = value => JSON.parse(JSON.stringify(value));
    const isDirty = () => JSON.stringify(state.data) !== state.saved;

    function slug(text) {
        return String(text).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
            .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24).replace(/-+$/g, '');
    }

    function newId(text) {
        const used = new Set([...state.data.goals, ...state.data.checklists].map(entry => entry.id));
        for (;;) {
            const id = `${slug(text) || 'item'}-${Math.random().toString(36).slice(2, 6)}`;
            if (!used.has(id)) return id;
        }
    }

    function setStatus(kind, message) {
        els.status.textContent = message;
        if (kind) els.status.dataset.state = kind; else delete els.status.dataset.state;
    }

    function blankData(value) {
        const goals = Array.isArray(value?.goals) ? value.goals : [];
        const checklists = Array.isArray(value?.checklists) ? value.checklists : [];
        return {
            goals: goals.filter(goal => goal && typeof goal === 'object'),
            checklists: checklists.filter(list => list && typeof list === 'object').map(list => ({ ...list, items: Array.isArray(list.items) ? list.items : [] }))
        };
    }

    /* ---------- Progress ---------- */

    function autoValue(goal) {
        if (!state.levels) return null;
        if (goal.auto.kind === 'count') return state.levels.length;
        const top = sortLevels(state.levels, 'difficulty-desc').slice(0, goal.auto.n);
        if (!isNumber(goal.auto.minDifficulty)) return top.length;
        return top.filter(level => (getDifficulty(level) ?? -1) >= goal.auto.minDifficulty).length;
    }

    // { value, target } for goals with a number, null for the rest. value is null while levels load.
    function progressOf(goal) {
        if (goal.type === 'check') return { value: goal.done ? 1 : 0, target: 1 };
        if (goal.type !== 'counter') return null;
        const value = goal.auto ? autoValue(goal) : goal.progress;
        return { value, target: goal.target };
    }

    const isComplete = goal => {
        if (goal.type === 'text') return goal.done === true;
        const progress = progressOf(goal);
        return Boolean(progress) && progress.value !== null && progress.value >= progress.target;
    };

    function needsLevels() {
        return state.data.goals.some(goal => goal.auto);
    }

    async function ensureLevels() {
        if (state.levels || state.levelsLoading || !needsLevels()) return;
        state.levelsLoading = true;
        try {
            const index = await (await fetch('../data/_edl.json')).json();
            const results = await Promise.allSettled(index.map(fetchLevel));
            state.levels = results.filter(result => result.status === 'fulfilled').map(result => result.value);
        } catch {
            state.levels = null;
        }
        state.levelsLoading = false;
        render();
    }

    /* ---------- Rendering ---------- */

    function sections() {
        const names = [];
        for (const goal of state.data.goals) if (!names.includes(goal.section)) names.push(goal.section);
        return names;
    }

    function renderNav() {
        els.search.hidden = state.tab !== 'checklists' || !state.data.checklists.length;
        if (state.tab === 'goals') {
            const names = sections();
            if (state.section !== '*' && !names.includes(state.section)) state.section = '*';
            const items = [{ key: '*', label: 'All goals' }, ...names.map(name => ({ key: name, label: name }))];
            els.nav.innerHTML = items.map(item => {
                const current = item.key === state.section;
                return `<li><button type="button" class="ranking-item" data-action="pick-section" data-key="${esc(item.key)}"${current ? ' aria-current="true"' : ''}><span class="level-name">${esc(item.label)}</span></button></li>`;
            }).join('');
        } else {
            const lists = state.data.checklists;
            if (!lists.some(list => list.id === state.listId)) state.listId = lists[0]?.id ?? null;
            els.nav.innerHTML = lists.length
                ? lists.map(list => {
                    const current = list.id === state.listId;
                    return `<li><button type="button" class="ranking-item" data-action="pick-list" data-key="${esc(list.id)}"${current ? ' aria-current="true"' : ''}><span class="level-name">${esc(list.title)}</span></button></li>`;
                }).join('')
                : '<li class="list-empty">No checklists yet.</li>';
        }
    }

    function progressBar(value, target, label) {
        const percent = value === null || target <= 0 ? 0 : Math.min(100, Math.round((value / target) * 100));
        return `<div class="progress" role="progressbar" aria-label="${esc(label)}" aria-valuemin="0" aria-valuemax="${target}" aria-valuenow="${value ?? 0}"><span style="width:${percent}%"></span></div>`;
    }

    function goalCard(goal) {
        const open = state.open.has(goal.id);
        const progress = progressOf(goal);
        const done = isComplete(goal);
        const editing = state.editing;
        const dataId = `data-id="${esc(goal.id)}"`;
        let lead = '';
        let body = '';
        let value = '';

        if (goal.type === 'check' || goal.type === 'text') {
            lead = `<input type="checkbox" class="wish-check" ${dataId} data-action="toggle-goal" aria-label="${esc(goal.title)}"${goal.done ? ' checked' : ''}${editing ? '' : ' disabled'}>`;
        }
        if (goal.type === 'counter') {
            const shown = progress.value === null ? '…' : progress.value;
            body = progressBar(progress.value, progress.target, `${goal.title} progress`);
            if (editing && !goal.auto) {
                value = `<span class="goal-stepper"><button type="button" class="button button-quiet" ${dataId} data-action="step-goal" data-step="-1" aria-label="Decrease ${esc(goal.title)}">−</button>`
                    + `<input type="number" class="goal-number" ${dataId} data-action="set-progress" min="0" max="${goal.target}" value="${goal.progress}" aria-label="${esc(goal.title)} progress">`
                    + `<span class="goal-of">/ ${goal.target}</span>`
                    + `<button type="button" class="button button-quiet" ${dataId} data-action="step-goal" data-step="1" aria-label="Increase ${esc(goal.title)}">+</button></span>`;
            } else {
                value = `<span class="goal-value">${shown}/${goal.target}</span>`;
            }
        } else if (goal.type === 'text' && editing) {
            value = `<input type="text" class="goal-status-input" ${dataId} data-action="set-status" maxlength="200" value="${esc(goal.status)}" placeholder="Status" aria-label="${esc(goal.title)} status">`;
        } else if (goal.type === 'text' && goal.status) {
            value = `<span class="goal-value goal-status">${esc(goal.status)}</span>`;
        }

        let details = '';
        if (goal.details) details += `<p class="goal-note">${esc(goal.details)}</p>`;
        if (goal.auto) {
            const tier = isNumber(goal.auto.minDifficulty) ? TIER_CHOICES.find(choice => choice.min === goal.auto.minDifficulty)?.name : null;
            details += `<p class="goal-auto">${goal.auto.kind === 'count'
                ? 'Counted automatically from the levels on the Extreme Demon List.'
                : `Counted automatically: the top ${goal.auto.n} of the Extreme Demon List${isNumber(goal.auto.minDifficulty) ? `, rated ${tier ? `${esc(tier)} or higher` : `${goal.auto.minDifficulty}+`}` : ''}.`}</p>`;
        }
        if (!details && !editing) details = '<p class="goal-note goal-note-empty">No extra details.</p>';
        if (editing) {
            details += `<div class="goal-edit">`
                + `<label>Title <input type="text" maxlength="120" ${dataId} data-action="set-title" value="${esc(goal.title)}"></label>`
                + `<label>Details <textarea rows="2" maxlength="1000" ${dataId} data-action="set-details">${esc(goal.details ?? '')}</textarea></label>`
                + (goal.type === 'counter' && !(goal.auto?.kind === 'top')
                    ? `<label>Target <input type="number" min="1" max="100000" ${dataId} data-action="set-target" value="${goal.target}"></label>` : '')
                + `<div class="goal-edit-actions"><button type="button" class="button button-quiet" ${dataId} data-action="move-goal" data-step="-1">Move up</button>`
                + `<button type="button" class="button button-quiet" ${dataId} data-action="move-goal" data-step="1">Move down</button>`
                + `<button type="button" class="button button-danger" ${dataId} data-action="delete-goal">Delete goal</button></div></div>`;
        }

        return `<li class="goal${done ? ' goal-done' : ''}" ${dataId}>`
            + `<div class="goal-row">${lead}<div class="goal-main"><span class="goal-title">${esc(goal.title)}</span>${body}</div>${value}`
            + `<button type="button" class="goal-toggle" ${dataId} data-action="toggle-open" aria-expanded="${open}" aria-controls="details-${esc(goal.id)}" aria-label="${open ? 'Hide' : 'Show'} details for ${esc(goal.title)}"><span aria-hidden="true">▾</span></button></div>`
            + `<div class="goal-details" id="details-${esc(goal.id)}"${open ? '' : ' hidden'}>${details}</div></li>`;
    }

    function sectionSummary(goals) {
        return { complete: goals.filter(isComplete).length, total: goals.length };
    }

    function goalBuilder() {
        const sectionOptions = sections().map(name => `<option value="${esc(name)}"></option>`).join('');
        const tiers = TIER_CHOICES.map(choice => `<option value="${choice.min}">${esc(choice.name)} or higher</option>`).join('');
        return `<form class="wish-builder" id="goal-builder" novalidate>
            <h2>Add a goal</h2>
            <div class="field"><label for="b-preset">Preset</label>
                <select id="b-preset">
                    <option value="counter">Counter (you set the progress, like 21/25)</option>
                    <option value="top">Top N of my list (counts itself)</option>
                    <option value="count">Total levels beaten (counts itself)</option>
                    <option value="check">Done / not done</option>
                    <option value="text">Status note (with a checkbox)</option>
                </select></div>
            <div class="field"><label for="b-title">Title</label><input id="b-title" type="text" maxlength="120" autocomplete="off" placeholder="Leave blank to name it automatically for the counting presets"></div>
            <div class="field"><label for="b-section">Section</label><input id="b-section" type="text" maxlength="60" list="b-sections" autocomplete="off" placeholder="2027 Goals"><datalist id="b-sections">${sectionOptions}</datalist></div>
            <div class="field-grid">
                <div class="field" data-for="counter count"><label for="b-target">Target</label><input id="b-target" type="number" min="1" max="100000" value="25"></div>
                <div class="field" data-for="counter"><label for="b-progress">Starting progress</label><input id="b-progress" type="number" min="0" max="100000" value="0"></div>
                <div class="field" data-for="top"><label for="b-n">How many from the top</label><input id="b-n" type="number" min="1" max="1000" value="25"></div>
                <div class="field" data-for="top"><label for="b-tier">Must be rated</label><select id="b-tier"><option value="">Anything (just fill the top N)</option>${tiers}</select></div>
            </div>
            <div class="field"><label for="b-details">Details (optional)</label><textarea id="b-details" rows="2" maxlength="1000"></textarea></div>
            <p id="b-error" class="field-error" role="alert" hidden></p>
            <button class="button" type="submit">Add goal</button>
        </form>`;
    }

    function renderGoals() {
        const goals = state.data.goals.filter(goal => state.section === '*' || goal.section === state.section);
        const names = state.section === '*' ? sections() : [state.section];
        const groups = names.map(name => {
            const inSection = goals.filter(goal => goal.section === name);
            const { complete, total } = sectionSummary(inSection);
            return `<section class="wish-section"><header class="wish-section-header"><h2>${esc(name)}</h2><span class="wish-count">${complete} / ${total} complete</span></header>`
                + `<ul class="goal-list">${inSection.map(goalCard).join('')}</ul></section>`;
        }).join('');
        const empty = state.data.goals.length ? '' : `<p class="preview-empty"><em>${state.editing ? 'No goals yet. Add one below.' : 'No goals yet.'}</em></p>`;
        return groups + empty + (state.editing ? goalBuilder() : '');
    }

    function renderChecklist() {
        const list = state.data.checklists.find(entry => entry.id === state.listId);
        const create = state.editing ? `<form class="wish-builder" id="list-builder" novalidate><h2>New checklist</h2>
            <div class="field"><label for="l-title">Name</label><input id="l-title" type="text" maxlength="80" autocomplete="off"></div>
            <p id="l-error" class="field-error" role="alert" hidden></p><button class="button" type="submit">Create checklist</button></form>` : '';
        if (!list) return `<p class="preview-empty"><em>${state.editing ? 'No checklists yet. Create one below.' : 'No checklists yet.'}</em></p>${create}`;

        const total = list.items.length;
        const beaten = list.items.filter(item => item.done).length;
        const query = normalizeText(state.query);
        const rows = list.items.map((item, index) => ({ item, index }))
            .filter(({ item }) => !query || normalizeText(item.name).includes(query) || String(item.levelId ?? '').includes(query))
            .map(({ item, index }) => {
                const remove = state.editing ? `<button type="button" class="button button-danger wish-remove" data-action="delete-item" data-index="${index}" aria-label="Remove ${esc(item.name)}">Remove</button>` : '';
                return `<li class="check-row${item.done ? ' check-done' : ''}"><label><input type="checkbox" class="wish-check" data-action="toggle-item" data-index="${index}"${item.done ? ' checked' : ''}${state.editing ? '' : ' disabled'}>`
                    + `<span class="check-text"><span class="check-name">${esc(item.name)}</span>${item.levelId ? `<span class="check-id">${esc(item.levelId)}</span>` : ''}${item.note ? `<span class="check-note">${esc(item.note)}</span>` : ''}</span></label>${remove}</li>`;
            }).join('');

        const manage = state.editing ? `<form class="wish-builder" id="item-builder" novalidate><h2>Add levels</h2>
            <div class="field"><label for="i-lines">One per line: name, level ID, note (ID and note are optional)</label>
            <textarea id="i-lines" rows="4" placeholder="Sapphire Angel, 69617575&#10;Paranoid Android, 111731617, 78-100x3"></textarea></div>
            <p id="i-error" class="field-error" role="alert" hidden></p><button class="button" type="submit">Add to this checklist</button></form>
            <div class="wish-builder"><h2>This checklist</h2><div class="field"><label for="l-rename">Name</label><input id="l-rename" type="text" maxlength="80" data-action="rename-list" value="${esc(list.title)}"></div>
            <div class="goal-edit-actions"><button type="button" class="button button-danger" data-action="delete-list">Delete this checklist</button></div></div>${create}` : '';

        return `<section class="wish-section"><header class="wish-section-header"><h2>${esc(list.title)}</h2><span class="wish-count">${beaten} / ${total} beaten</span></header>`
            + progressBar(beaten, total || 1, `${list.title} progress`)
            + (rows ? `<ul class="check-list">${rows}</ul>` : `<p class="preview-empty"><em>${total ? 'Nothing matches that search.' : 'This checklist is empty.'}</em></p>`)
            + `</section>${manage}`;
    }

    function updateBuilderFields() {
        const preset = $('b-preset')?.value;
        document.querySelectorAll('#goal-builder [data-for]').forEach(field => {
            field.hidden = !field.dataset.for.split(' ').includes(preset);
        });
    }

    function render() {
        els.tabGoals.setAttribute('aria-selected', String(state.tab === 'goals'));
        els.tabLists.setAttribute('aria-selected', String(state.tab === 'checklists'));
        renderNav();

        // Keep what is being typed in the builders when something else on the page changes.
        const keep = {};
        els.main.querySelectorAll('form.wish-builder input, form.wish-builder textarea, form.wish-builder select').forEach(field => { if (field.id) keep[field.id] = field.value; });

        els.main.innerHTML = state.tab === 'goals' ? renderGoals() : renderChecklist();

        Object.entries(keep).forEach(([id, value]) => { const field = $(id); if (field) field.value = value; });
        updateBuilderFields();

        els.mode.textContent = state.editing ? (isDirty() ? 'Editing - unsaved changes' : 'Editing') : 'Viewing';
        els.edit.hidden = state.editing;
        els.save.hidden = els.discard.hidden = els.lock.hidden = !state.editing;
        els.save.disabled = state.busy || !isDirty();
        els.discard.disabled = state.busy || !isDirty();
        if (needsLevels() && !state.levels) ensureLevels();
    }

    /* ---------- Session and worker calls ---------- */

    function loadSession() {
        try {
            const stored = JSON.parse(sessionStorage.getItem(SESSION_KEY));
            if (stored && typeof stored.token === 'string' && stored.exp > Date.now() + 5000) return stored;
        } catch { /* none */ }
        return null;
    }

    const storeSession = value => { try { sessionStorage.setItem(SESSION_KEY, JSON.stringify(value)); } catch { /* private mode */ } };
    const dropSession = () => { try { sessionStorage.removeItem(SESSION_KEY); } catch { /* private mode */ } };

    async function callWorker(path, body) {
        let response;
        try {
            response = await fetch(WORKER_URL.replace(/\/+$/, '') + path, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...(state.session ? { Authorization: `Bearer ${state.session.token}` } : {}) },
                body: JSON.stringify(body)
            });
        } catch {
            return { status: 0, data: {} };
        }
        let data = {};
        try { data = await response.json(); } catch { /* not JSON */ }
        return { status: response.status, data };
    }

    function scheduleExpiry() {
        clearTimeout(expiryTimer);
        if (!state.session) return;
        expiryTimer = setTimeout(() => leaveEditing('error', 'Your session ended. Unlock again to keep editing.'), Math.min(Math.max(state.session.exp - Date.now(), 0), 2_000_000_000));
    }

    // Goes back to the public view. Unsaved changes are dropped (the person was asked first where it matters).
    function leaveEditing(kind = '', message = '') {
        clearTimeout(expiryTimer);
        state.session = null;
        state.editing = false;
        state.blob = null;
        dropSession();
        if (state.publicCopy) { state.data = clone(state.publicCopy); state.saved = JSON.stringify(state.data); }
        els.unlock.hidden = true;
        setStatus(kind, message);
        render();
    }

    async function startEditing() {
        setStatus('info', 'Loading…');
        const { status, data } = await callWorker('/wishlist/read', {});
        if (status === 200 && data.wishlist) {
            state.data = blankData(data.wishlist);
            state.saved = JSON.stringify(state.data);
            state.blob = data.blob ?? null;
            state.editing = true;
            els.unlock.hidden = true;
            setStatus('', '');
            scheduleExpiry();
            render();
        } else if (status === 401) {
            state.session = null;
            dropSession();
            els.unlock.hidden = false;
            setStatus('error', 'Enter a new code to start editing.');
            els.code.focus();
        } else if (status === 404) {
            // An older Worker still answers "Not found." for the wishlist addresses.
            setStatus('error', 'The Add service needs its new code before the to do list can be edited. See worker/README.md, section 8.');
        } else {
            setStatus('error', status === 0 ? "Couldn't reach the Add service. Check your connection." : (data.error || 'Something went wrong. Try again.'));
        }
    }

    async function handleUnlock(event) {
        event.preventDefault();
        if (state.busy) return;
        const code = els.code.value.replace(/\s+/g, '');
        if (!/^\d{6}$/.test(code)) { setStatus('error', 'Enter the 6-digit code from your authenticator app.'); return; }

        state.busy = true;
        els.unlockButton.disabled = true;
        setStatus('info', 'Checking…');
        const { status, data } = await callWorker('/login', { code });
        state.busy = false;
        els.unlockButton.disabled = false;

        if (status === 200 && typeof data.token === 'string' && Number.isFinite(data.expiresAt)) {
            state.session = { token: data.token, exp: data.expiresAt };
            storeSession(state.session);
            els.code.value = '';
            await startEditing();
        } else if (status === 429) {
            const minutes = Math.max(1, Math.ceil((Number(data.retryAfter) || 60) / 60));
            setStatus('error', `Too many wrong codes. Try again in about ${minutes} minute${minutes === 1 ? '' : 's'}.`);
        } else if (status === 0) {
            setStatus('error', "Couldn't reach the Add service. Check your connection.");
        } else {
            setStatus('error', data.error || 'Something went wrong. Try again.');
            els.code.select();
        }
    }

    async function handleSave() {
        if (state.busy || !isDirty()) return;
        state.busy = true;
        render();
        setStatus('info', 'Saving…');
        const { status, data } = await callWorker('/wishlist/save', { wishlist: state.data, blob: state.blob });
        if (status === 200 && data.ok) {
            // Read it back so the next save starts from the saved version.
            const fresh = await callWorker('/wishlist/read', {});
            state.busy = false;
            if (fresh.status === 200) { state.blob = fresh.data.blob ?? null; state.saved = JSON.stringify(state.data); }
            setStatus('success', 'Saved. The public page updates in a minute or two.');
            render();
            return;
        }
        state.busy = false;
        if (status === 401) {
            // Keep the edits on screen; just ask for a code again.
            state.session = null;
            dropSession();
            els.unlock.hidden = false;
            setStatus('error', 'Your session ended. Enter a new code, then press Save again. Your changes are still here.');
        } else if (status === 404) {
            setStatus('error', 'The Add service needs its new code before the to do list can be saved. See worker/README.md, section 8. Your changes are still here.');
        } else if (status === 0) {
            setStatus('error', "Couldn't reach the Add service. Your changes are still here; try again.");
        } else {
            setStatus('error', data.error || 'Something went wrong. Your changes are still here.');
        }
        render();
    }

    async function handleUnlockedSave() {
        if (!state.session) { els.unlock.hidden = false; setStatus('error', 'Enter a code to save.'); return; }
        await handleSave();
    }

    /* ---------- Editing actions ---------- */

    const findGoal = id => state.data.goals.find(goal => goal.id === id);
    const currentList = () => state.data.checklists.find(list => list.id === state.listId);
    const toCount = (value, min, max) => Math.min(max, Math.max(min, Number.parseInt(value, 10) || 0));

    function moveGoal(goal, step) {
        const goals = state.data.goals;
        let index = goals.indexOf(goal);
        for (let next = index + step; next >= 0 && next < goals.length; next += step) {
            if (goals[next].section === goal.section) {
                [goals[index], goals[next]] = [goals[next], goals[index]];
                return;
            }
        }
    }

    function showError(id, message) {
        const box = $(id);
        if (!box) return;
        box.textContent = message;
        box.hidden = !message;
    }

    function addGoalFromForm() {
        const preset = $('b-preset').value;
        const section = $('b-section').value.trim();
        let title = $('b-title').value.trim();
        const details = $('b-details').value.trim();
        if (!section) return showError('b-error', 'Choose or type a section, like "2027 Goals".');
        if (state.data.goals.length >= LIMITS.goals) return showError('b-error', `You can have at most ${LIMITS.goals} goals.`);

        const goal = { id: '', section, title: '', type: preset === 'check' || preset === 'text' ? preset : 'counter' };
        if (preset === 'counter' || preset === 'count') {
            const target = Number.parseInt($('b-target').value, 10);
            if (!Number.isInteger(target) || target < 1 || target > 100000) return showError('b-error', 'The target must be a whole number from 1 to 100,000.');
            goal.target = target;
            if (preset === 'counter') {
                const progress = Number.parseInt($('b-progress').value || '0', 10);
                if (!Number.isInteger(progress) || progress < 0 || progress > target) return showError('b-error', 'Starting progress must be between 0 and the target.');
                goal.progress = progress;
            } else {
                goal.auto = { kind: 'count' };
                title = title || `Beat ${target} levels`;
            }
        } else if (preset === 'top') {
            const n = Number.parseInt($('b-n').value, 10);
            if (!Number.isInteger(n) || n < 1 || n > 1000) return showError('b-error', 'Use a whole number from 1 to 1000.');
            goal.target = n;
            goal.auto = { kind: 'top', n };
            const min = Number($('b-tier').value);
            if (min) goal.auto.minDifficulty = min;
            const tierName = TIER_CHOICES.find(choice => choice.min === min)?.name;
            title = title || `Top ${n}${tierName ? ` ${tierName}+` : ''}`;
        } else if (preset === 'check') {
            goal.done = false;
        } else {
            goal.status = '';
            goal.done = false;
        }
        if (!title) return showError('b-error', 'Give the goal a title.');
        goal.title = title;
        goal.id = newId(title);
        if (details) goal.details = details;

        // Same order the saved file uses.
        const ordered = { id: goal.id, section: goal.section, title: goal.title, type: goal.type };
        for (const key of ['target', 'progress', 'auto', 'status', 'done', 'details']) if (goal[key] !== undefined) ordered[key] = goal[key];
        state.data.goals.push(ordered);
        state.open.add(ordered.id);
        state.section = '*';
        ['b-title', 'b-details'].forEach(id => { $(id).value = ''; });
        setStatus('', '');
        render();
    }

    function addLinesToList() {
        const list = currentList();
        const lines = $('i-lines').value.split('\n').map(line => line.trim()).filter(Boolean);
        if (!list || !lines.length) return showError('i-error', 'Type at least one level.');
        const items = [];
        for (const line of lines) {
            const parts = line.split(',').map(part => part.trim());
            const name = parts[0];
            const levelId = parts[1] ?? '';
            const note = parts.slice(2).join(', ');
            if (!name || name.length > 100) return showError('i-error', `"${line.slice(0, 40)}": the name must be 1-100 characters.`);
            if (levelId && !/^\d{1,12}$/.test(levelId)) return showError('i-error', `"${name}": the level ID must be digits only.`);
            if (note.length > 100) return showError('i-error', `"${name}": keep the note under 100 characters.`);
            items.push({ name, ...(levelId ? { levelId } : {}), ...(note ? { note } : {}), done: false });
        }
        const total = state.data.checklists.reduce((sum, entry) => sum + entry.items.length, 0);
        if (total + items.length > LIMITS.items) return showError('i-error', `That would pass the limit of ${LIMITS.items} checklist items.`);
        list.items.push(...items);
        $('i-lines').value = '';
        render();
    }

    function createList() {
        const title = $('l-title').value.trim();
        if (!title) return showError('l-error', 'Give the checklist a name.');
        if (state.data.checklists.length >= LIMITS.checklists) return showError('l-error', `You can have at most ${LIMITS.checklists} checklists.`);
        const list = { id: newId(title), title, items: [] };
        state.data.checklists.push(list);
        state.listId = list.id;
        $('l-title').value = '';
        render();
    }

    /* ---------- Events ---------- */

    function onClick(event) {
        const target = event.target.closest('[data-action]');
        if (!target || target.matches('input, textarea')) return;
        const { action } = target.dataset;
        const goal = target.dataset.id ? findGoal(target.dataset.id) : null;

        if (action === 'pick-section') { state.section = target.dataset.key; render(); }
        else if (action === 'pick-list') { state.listId = target.dataset.key; state.query = ''; els.searchInput.value = ''; render(); }
        else if (action === 'toggle-open' && goal) { state.open.has(goal.id) ? state.open.delete(goal.id) : state.open.add(goal.id); render(); }
        else if (!state.editing) return;
        else if (action === 'step-goal' && goal) { goal.progress = toCount(goal.progress + Number(target.dataset.step), 0, goal.target); render(); }
        else if (action === 'move-goal' && goal) { moveGoal(goal, Number(target.dataset.step)); render(); }
        else if (action === 'delete-goal' && goal) {
            if (window.confirm(`Delete the goal "${goal.title}"?`)) { state.data.goals = state.data.goals.filter(entry => entry !== goal); render(); }
        } else if (action === 'delete-item') {
            const list = currentList();
            const item = list?.items[Number(target.dataset.index)];
            if (item && window.confirm(`Remove "${item.name}" from this checklist?`)) { list.items.splice(Number(target.dataset.index), 1); render(); }
        } else if (action === 'delete-list') {
            const list = currentList();
            if (list && window.confirm(`Delete the checklist "${list.title}" and all ${list.items.length} levels in it?`)) {
                state.data.checklists = state.data.checklists.filter(entry => entry !== list);
                render();
            }
        }
    }

    // Text boxes and checkboxes change the data as they are used. They do not re-draw the page
    // while typing, so the cursor stays put.
    function onInput(event) {
        const target = event.target;
        if (target.id === 'b-preset') { updateBuilderFields(); return; }
        if (!state.editing || !target.dataset?.action) return;
        const goal = target.dataset.id ? findGoal(target.dataset.id) : null;
        const { action } = target.dataset;

        if (action === 'set-progress' && goal) goal.progress = toCount(target.value, 0, goal.target);
        else if (action === 'set-status' && goal) goal.status = target.value.slice(0, 200);
        else if (action === 'set-title' && goal) goal.title = target.value.slice(0, 120) || goal.title;
        else if (action === 'set-details' && goal) { const text = target.value.slice(0, 1000); if (text.trim()) goal.details = text; else delete goal.details; }
        else if (action === 'set-target' && goal) {
            goal.target = toCount(target.value, 1, 100000) || 1;
            if (!goal.auto) goal.progress = Math.min(goal.progress, goal.target);
        } else if (action === 'rename-list') { const list = currentList(); if (list) list.title = target.value.slice(0, 80) || list.title; }
        else return;

        els.mode.textContent = isDirty() ? 'Editing - unsaved changes' : 'Editing';
        els.save.disabled = state.busy || !isDirty();
        els.discard.disabled = state.busy || !isDirty();
    }

    function onChange(event) {
        const target = event.target;
        if (!state.editing || !target.dataset?.action) return;
        if (target.dataset.action === 'toggle-goal') { const goal = findGoal(target.dataset.id); if (goal) goal.done = target.checked; render(); }
        else if (target.dataset.action === 'toggle-item') { const item = currentList()?.items[Number(target.dataset.index)]; if (item) item.done = target.checked; render(); }
        else if (['set-progress', 'set-target', 'set-title', 'rename-list'].includes(target.dataset.action)) render();
    }

    function onSubmit(event) {
        const form = event.target;
        if (!form.matches('form.wish-builder')) return;
        event.preventDefault();
        if (!state.editing) return;
        if (form.id === 'goal-builder') addGoalFromForm();
        else if (form.id === 'item-builder') addLinesToList();
        else if (form.id === 'list-builder') createList();
    }

    function setTab(tab) {
        state.tab = tab;
        state.query = '';
        els.searchInput.value = '';
        render();
    }

    async function init() {
        els.main.addEventListener('click', onClick);
        els.nav.addEventListener('click', onClick);
        els.main.addEventListener('input', onInput);
        els.main.addEventListener('change', onChange);
        els.main.addEventListener('submit', onSubmit);
        els.tabGoals.addEventListener('click', () => setTab('goals'));
        els.tabLists.addEventListener('click', () => setTab('checklists'));
        els.searchInput.addEventListener('input', () => { state.query = els.searchInput.value; render(); });
        els.unlock.addEventListener('submit', handleUnlock);
        els.edit.addEventListener('click', async () => {
            state.session = loadSession();
            if (state.session) await startEditing();
            else { els.unlock.hidden = false; setStatus('', ''); els.code.focus(); }
        });
        els.save.addEventListener('click', handleUnlockedSave);
        els.discard.addEventListener('click', () => {
            if (!isDirty() || window.confirm('Throw away your unsaved changes?')) { state.data = JSON.parse(state.saved); render(); }
        });
        els.lock.addEventListener('click', () => {
            if (isDirty() && !window.confirm('You have unsaved changes. Lock anyway and lose them?')) return;
            leaveEditing('success', 'Locked.');
        });
        window.addEventListener('beforeunload', event => { if (state.editing && isDirty()) { event.preventDefault(); event.returnValue = ''; } });

        try {
            const response = await fetch('../data/wishlist.json');
            if (response.ok) state.data = blankData(await response.json());
            else if (response.status !== 404) throw new Error('bad status');
        } catch {
            setStatus('error', 'The to do list could not be loaded.');
        }
        state.saved = JSON.stringify(state.data);
        state.publicCopy = clone(state.data);
        render();
    }

    init();
})();
