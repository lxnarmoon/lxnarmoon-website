// Add / edit page for levels and towers.
//
// Unlocks with a Google Authenticator code, then talks to the Cloudflare Worker in /worker, which
// writes the files on GitHub. This script holds no secrets: the worker checks the code and keeps the
// GitHub token. Each page describes its own form in window.ADMIN (see admin-config-level.js and
// admin-config-tower.js); everything else is shared. WORKER_URL lives in worker-config.js.

(() => {
    const cfg = window.ADMIN;
    const SESSION_KEY = 'addLevelSession';
    const FILE_PATTERN = /^[a-z0-9]+(_[a-z0-9]+)*$/;
    const MAX_TOWER_SECONDS = 999 * 3600 + 59 * 60 + 59;

    const $ = id => document.getElementById(id);
    const field = key => $(`f-${key}`);

    const setupCard = $('setup-card');
    const lockCard = $('lock-card');
    const addCard = $('add-card');
    const unlockForm = $('unlock-form');
    const authCode = $('auth-code');
    const unlockButton = $('unlock-button');
    const unlockStatus = $('unlock-status');
    const lockButton = $('lock-button');
    const levelForm = $('level-form');
    const submitButton = $('submit-button');
    const previewButton = $('preview-button');
    const noAnnounce = $('no-announce');
    const announceOption = $('announce-option');
    const formStatus = $('form-status');
    const jsonPreview = $('json-preview');
    const summaryLive = $('score-live');
    const fileDetails = $('file-details');
    const announceBox = $('announce-box');
    const announceTitle = $('announce-title');
    const announcePreview = $('announce-preview');
    const editDetails = $('edit-details');
    const editSearch = $('edit-search');
    const editSelect = $('edit-select');
    const editLoad = $('edit-load');
    const editStatus = $('edit-status');
    const editBanner = $('edit-banner');
    const cancelEditButton = $('cancel-edit-button');
    const deleteButton = $('delete-button');
    const sclpButton = $('sclp-button');
    const sclpStatus = $('sclp-status');

    let session = null;
    let expiryTimer = null;
    let fileTouched = false;
    let busy = false;
    let editing = null;      // { file, blob, name } while an existing entry is open for editing
    let entries = null;      // [{ file, name, acronym? }] for the edit list, loaded on demand

    /* ---------- Small helpers ---------- */

    function setStatus(element, state, message) {
        element.dataset.state = state;
        element.textContent = message;
    }

    // Same rule as the worker, so the file name shown here is the one that gets saved.
    function slugify(name, fallback) {
        const slug = String(name)
            .normalize('NFD')
            .replace(/[̀-ͯ]/g, '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '_')
            .replace(/^_+|_+$/g, '')
            .slice(0, 60)
            .replace(/_+$/g, '');
        return slug || fallback || '';
    }

    /* ---------- Session (kept for this tab only) ---------- */

    function loadSession() {
        try {
            const stored = JSON.parse(sessionStorage.getItem(SESSION_KEY));
            if (stored && typeof stored.token === 'string' && stored.exp > Date.now() + 5000) return stored;
        } catch {
            // no usable session
        }
        return null;
    }

    function saveSession(value) {
        try { sessionStorage.setItem(SESSION_KEY, JSON.stringify(value)); } catch { /* private mode */ }
    }

    function clearSession() {
        try { sessionStorage.removeItem(SESSION_KEY); } catch { /* private mode */ }
    }

    function scheduleExpiry() {
        clearTimeout(expiryTimer);
        if (!session) return;
        const wait = Math.min(Math.max(session.exp - Date.now(), 0), 2_000_000_000);
        expiryTimer = setTimeout(() => {
            showLocked('error', `Your session ended. Enter a new code to keep working.`);
        }, wait);
    }

    /* ---------- Lock / unlock ---------- */

    function showLocked(state = '', message = '') {
        session = null;
        clearTimeout(expiryTimer);
        clearSession();
        addCard.hidden = true;
        lockCard.hidden = false;
        setStatus(unlockStatus, state, message);
        authCode.value = '';
        authCode.focus();
    }

    function showUnlocked(newSession) {
        session = newSession;
        saveSession(session);
        lockCard.hidden = true;
        addCard.hidden = false;
        setStatus(unlockStatus, '', '');
        scheduleExpiry();
        refresh();
        if (editDetails?.open) loadEntries();
    }

    async function callWorker(path, body, token) {
        let response;
        try {
            response = await fetch(WORKER_URL.replace(/\/+$/, '') + path, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...(token ? { Authorization: `Bearer ${token}` } : {})
                },
                body: JSON.stringify(body)
            });
        } catch {
            return { status: 0, data: {} };
        }
        let data = {};
        try { data = await response.json(); } catch { /* not JSON */ }
        return { status: response.status, data };
    }

    const UNREACHABLE = "Couldn't reach the Add service. Check your connection and the WORKER_URL setting.";

    async function handleUnlock(event) {
        event.preventDefault();
        if (busy) return;

        const code = authCode.value.replace(/\s+/g, '');
        if (!/^\d{6}$/.test(code)) {
            setStatus(unlockStatus, 'error', 'Enter the 6-digit code from your authenticator app.');
            return;
        }

        busy = true;
        unlockButton.disabled = true;
        setStatus(unlockStatus, 'info', 'Checking…');
        const { status, data } = await callWorker('/login', { code });
        busy = false;
        unlockButton.disabled = false;

        if (status === 200 && typeof data.token === 'string' && Number.isFinite(data.expiresAt)) {
            authCode.value = '';
            showUnlocked({ token: data.token, exp: data.expiresAt });
            field('name').focus();
        } else if (status === 429) {
            const minutes = Math.max(1, Math.ceil((Number(data.retryAfter) || 60) / 60));
            setStatus(unlockStatus, 'error', `Too many wrong codes. Try again in about ${minutes} minute${minutes === 1 ? '' : 's'}.`);
        } else if (status === 0) {
            setStatus(unlockStatus, 'error', UNREACHABLE);
        } else {
            setStatus(unlockStatus, 'error', data.error || 'Something went wrong. Try again.');
            authCode.select();
        }
    }

    /* ---------- Reading and checking the form ---------- */

    const BLANK = Symbol('blank');
    const DIFFICULTY_PATTERN = /^\d{1,3}(\.\d{1,4})?$/;

    // Each reader returns a value, BLANK when the field is empty, or throws a message for the field.
    // They mirror the worker's rules so mistakes are caught before sending. The worker checks again.
    const READERS = {
        text(spec) {
            const value = field(spec.key).value.replace(/\r\n?/g, '\n').trim();
            if (!value) return BLANK;
            if (value.length > spec.max) throw new Error(`Keep this under ${spec.max} characters.`);
            return value;
        },
        whole(spec) {
            const value = field(spec.key).value.trim();
            if (!value) return BLANK;
            const number = /^\d+$/.test(value) ? Number(value) : NaN;
            if (!Number.isInteger(number) || number < spec.min || number > spec.max) {
                throw new Error(`Use a whole number from ${spec.min.toLocaleString('en-US')} to ${spec.max.toLocaleString('en-US')}.`);
            }
            return number;
        },
        // Kept as text so "14.10" stays "14.10".
        difficulty(spec) {
            const value = field(spec.key).value.trim();
            if (!value) return BLANK;
            if (!DIFFICULTY_PATTERN.test(value) || Number(value) <= 0 || Number(value) > 100) throw new Error(spec.message);
            return value;
        },
        decimal(spec) {
            const value = field(spec.key).value.trim();
            if (!value) return BLANK;
            const pattern = spec.places ? new RegExp(`^\\d+(\\.\\d{1,${spec.places}})?$`) : /^\d+(\.\d+)?$/;
            const number = pattern.test(value) ? Number(value) : NaN;
            if (!Number.isFinite(number) || number < spec.min || number > spec.max) throw new Error(spec.message);
            return number;
        },
        youtube(spec) {
            const value = READERS.text({ ...spec, max: spec.max ?? 200 });
            if (value === BLANK) return BLANK;
            if (!getYouTubeId(value)) throw new Error('Use a YouTube link (youtu.be, youtube.com/watch, /shorts, /embed or /live).');
            return value;
        },
        httpurl(spec) {
            const value = READERS.text(spec);
            if (value === BLANK) return BLANK;
            try {
                const url = new URL(value);
                if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('x');
            } catch {
                throw new Error('Use a full web address starting with https://.');
            }
            return value;
        },
        date(spec) {
            const value = field(spec.key).value.trim();
            if (!value) return BLANK;
            const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
            const [year, month, day] = match ? match.slice(1).map(Number) : [0, 0, 0];
            const check = new Date(Date.UTC(year, month - 1, day));
            const real = match && year >= 2000 && year <= 2100
                && check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
            if (!real) throw new Error('Use a real date.');
            return value;
        },
        // Hours, minutes and seconds in three boxes, saved as one number of seconds.
        duration(spec) {
            const parts = ['h', 'm', 's'].map(unit => $(`f-${spec.key}-${unit}`).value.trim());
            if (parts.every(part => !part)) return BLANK;
            const [hours, minutes, seconds] = parts.map(part => (part === '' ? 0 : /^\d+$/.test(part) ? Number(part) : NaN));
            const ok = Number.isInteger(hours) && Number.isInteger(minutes) && Number.isInteger(seconds)
                && hours <= 999 && minutes <= 59 && seconds <= 59;
            if (!ok) throw new Error('Use whole numbers: hours up to 999, minutes and seconds up to 59.');
            const total = hours * 3600 + minutes * 60 + seconds;
            if (total > MAX_TOWER_SECONDS) throw new Error('That time is too long.');
            return total;
        }
    };

    function readForm() {
        const errors = {};
        const level = {};

        for (const spec of cfg.fields) {
            try {
                const value = READERS[spec.type](spec);
                if (value === BLANK) {
                    if (spec.required) errors[spec.key] = 'Required.';
                } else {
                    level[spec.key] = value;
                }
            } catch (error) {
                errors[spec.key] = error.message;
            }
        }

        const file = field('file').value.trim();
        if (file && (file.length > 60 || !FILE_PATTERN.test(file))) {
            errors.file = 'Use lowercase letters, numbers and single underscores, like my_level.';
        }

        return { level, file, errors };
    }

    // Puts a saved entry back into the form (used when editing).
    function writeForm(entry) {
        for (const spec of cfg.fields) {
            const value = entry?.[spec.key];
            if (spec.type === 'duration') {
                const total = Number.isFinite(value) ? Math.max(0, Math.floor(value)) : null;
                $(`f-${spec.key}-h`).value = total === null ? '' : String(Math.floor(total / 3600));
                $(`f-${spec.key}-m`).value = total === null ? '' : String(Math.floor((total % 3600) / 60));
                $(`f-${spec.key}-s`).value = total === null ? '' : String(total % 60);
            } else {
                field(spec.key).value = value === undefined || value === null ? '' : String(value);
            }
        }
    }

    function showFieldErrors(errors) {
        for (const key of [...cfg.fields.map(spec => spec.key), 'file']) {
            const message = errors[key];
            const messageElement = $(`e-${key}`);
            const target = field(key) ?? $(`f-${key}-h`);
            if (!messageElement) continue;
            if (message) {
                messageElement.textContent = message;
                messageElement.hidden = false;
                target?.setAttribute('aria-invalid', 'true');
            } else {
                messageElement.textContent = '';
                messageElement.hidden = true;
                target?.removeAttribute('aria-invalid');
            }
        }
        if (errors.file) fileDetails.open = true;
    }

    function focusFirstInvalid(errors) {
        const first = [...cfg.fields.map(spec => spec.key), 'file'].find(key => errors[key]);
        if (first) (field(first) ?? $(`f-${first}-h`))?.focus();
    }

    // Keeps the file name, the JSON preview and the live summary in step with the form.
    function refresh() {
        if (!fileTouched && !editing) {
            const name = field('name').value.trim();
            field('file').value = name ? slugify(name, cfg.fallbackFile(readForm().level)) : '';
        }

        const { level } = readForm();
        jsonPreview.textContent = Object.keys(level).length
            ? JSON.stringify(level, null, 4)
            : 'Fill in the form to see the JSON.';

        if (summaryLive && cfg.summary) summaryLive.textContent = cfg.summary(level);
    }

    /* ---------- Announcement box ---------- */

    function showAnnouncement(title, text) {
        if (typeof text !== 'string' || !text) {
            announceBox.hidden = true;
            announcePreview.textContent = '';
            return;
        }
        announceBox.dataset.kind = /preview/.test(title) ? 'preview' : 'result';
        announceTitle.textContent = title;
        announcePreview.textContent = text;
        announceBox.hidden = false;
    }

    const DISCORD_NOTES = {
        sent: 'Posted to Discord. ',
        skipped: 'Nothing was posted to Discord (no webhook is set up). ',
        declined: 'Nothing was posted to Discord, as you chose. ',
        failed: 'Saved, but the Discord post failed, so nothing was announced. The message is below if you want to post it by hand. '
    };

    function appendCommitLink(result) {
        if (typeof result.url === 'string' && /^https:\/\/github\.com\//.test(result.url)) {
            const link = document.createElement('a');
            link.href = result.url;
            link.textContent = 'View the commit';
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            formStatus.append(link);
        }
    }

    function showSuccess(entry, result) {
        formStatus.dataset.state = result.discord === 'failed' ? 'error' : 'success';
        formStatus.textContent = `Added “${entry.name}” as ${result.file}. ${DISCORD_NOTES[result.discord] ?? ''}It shows up once the site rebuilds from GitHub. `;
        if (result.discord === 'failed') showAnnouncement('Discord message (not posted)', result.announcement);
        else showAnnouncement('', '');
        appendCommitLink(result);
    }

    /* ---------- Saving a new entry ---------- */

    function clearForm() {
        // The Discord box keeps its setting between adds, so a run of quiet adds only needs one tick.
        const keepQuiet = noAnnounce?.checked ?? false;
        levelForm.reset();
        if (noAnnounce) noAnnounce.checked = keepQuiet;
        fileTouched = false;
        showFieldErrors({});
        if (sclpStatus) setStatus(sclpStatus, '', '');
        refresh();
    }

    async function handleSubmit(event) {
        event.preventDefault();
        if (busy || !session) return;
        if (editing) return saveEdit();

        const { level, file, errors } = readForm();
        showFieldErrors(errors);
        if (Object.keys(errors).length) {
            setStatus(formStatus, 'error', 'Some fields need fixing.');
            focusFirstInvalid(errors);
            return;
        }

        busy = true;
        submitButton.disabled = true;
        setStatus(formStatus, 'info', 'Saving to GitHub…');
        const body = { list: cfg.list, level };
        if (file) body.file = file;
        if (noAnnounce?.checked) body.announce = false;
        const { status, data } = await callWorker('/levels', body, session.token);
        busy = false;
        submitButton.disabled = false;

        if (status === 200 && data.ok) {
            const added = { ...level };
            clearForm();
            showSuccess(added, data);
            entries = null;
            if (editDetails?.open) loadEntries();
            field('name').focus();
        } else if (status === 401) {
            showLocked('error', data.error || 'Your session ended. Enter a new code to continue. Your form is kept.');
        } else if ((status === 400 || status === 409) && data.fields) {
            showFieldErrors(data.fields);
            setStatus(formStatus, 'error', data.error || 'Some fields need fixing.');
            focusFirstInvalid(data.fields);
        } else if (status === 0) {
            setStatus(formStatus, 'error', UNREACHABLE);
        } else {
            setStatus(formStatus, 'error', data.error || 'Something went wrong. Nothing was added.');
        }
    }

    // Shows the Discord message this entry would produce, without saving or posting anything.
    async function handlePreview() {
        if (busy || !session || editing) return;

        const { level, file, errors } = readForm();
        showFieldErrors(errors);
        if (Object.keys(errors).length) {
            setStatus(formStatus, 'error', 'Some fields need fixing before the announcement can be previewed.');
            focusFirstInvalid(errors);
            return;
        }

        busy = true;
        previewButton.disabled = true;
        submitButton.disabled = true;
        setStatus(formStatus, 'info', 'Working out the placements…');
        const body = { list: cfg.list, level };
        if (file) body.file = file;
        const { status, data } = await callWorker('/preview', body, session.token);
        busy = false;
        previewButton.disabled = false;
        submitButton.disabled = false;

        if (status === 200 && data.ok) {
            setStatus(formStatus, 'info', data.webhook
                ? 'Preview only. Nothing was saved or posted.'
                : 'Preview only. Nothing was saved or posted, and no Discord webhook is set up yet.');
            showAnnouncement('Discord message (preview, formatting symbols shown as typed)', data.announcement);
        } else if (status === 401) {
            showLocked('error', data.error || 'Your session ended. Enter a new code to continue. Your form is kept.');
        } else if (status === 400 && data.fields) {
            showFieldErrors(data.fields);
            setStatus(formStatus, 'error', data.error || 'Some fields need fixing.');
            focusFirstInvalid(data.fields);
        } else if (status === 0) {
            setStatus(formStatus, 'error', UNREACHABLE);
        } else if (status === 404) {
            setStatus(formStatus, 'error', 'The Add service needs its new code before it can preview. See worker/README.md.');
        } else {
            setStatus(formStatus, 'error', data.error || 'Something went wrong. Nothing was saved or posted.');
        }
    }

    /* ---------- Editing and deleting ---------- */

    function entryLabel(entry) {
        return entry.acronym ? `${entry.name} (${entry.acronym})` : entry.name;
    }

    function renderEntryOptions() {
        const needle = (editSearch?.value ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
        const previous = editSelect.value;
        editSelect.textContent = '';
        for (const entry of entries ?? []) {
            const label = entryLabel(entry);
            const haystack = `${label} ${entry.file}`.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
            if (needle && !haystack.includes(needle)) continue;
            const option = document.createElement('option');
            option.value = entry.file;
            option.textContent = label;
            editSelect.append(option);
        }
        if ([...editSelect.options].some(option => option.value === previous)) editSelect.value = previous;
        editLoad.disabled = !editSelect.options.length;
    }

    async function loadEntries() {
        if (!session || !editSelect) return;
        if (entries) {
            renderEntryOptions();
            return;
        }
        setStatus(editStatus, 'info', 'Loading the list…');
        const { status, data } = await callWorker('/entries', { list: cfg.list }, session.token);
        if (status === 200 && Array.isArray(data.entries)) {
            entries = data.entries;
            setStatus(editStatus, '', '');
            renderEntryOptions();
        } else if (status === 401) {
            showLocked('error', data.error || 'Your session ended. Enter a new code to continue.');
        } else if (status === 0) {
            setStatus(editStatus, 'error', UNREACHABLE);
        } else if (status === 404) {
            setStatus(editStatus, 'error', 'The Add service needs its new code before it can edit. See worker/README.md.');
        } else {
            setStatus(editStatus, 'error', data.error || 'Could not load the list.');
        }
    }

    function enterEdit(entry, file, blob) {
        editing = { file, blob, name: entry.name ?? file };
        fileTouched = true;
        levelForm.reset();
        writeForm(entry);
        field('file').value = file;
        field('file').readOnly = true;
        showFieldErrors({});
        showAnnouncement('', '');
        editBanner.textContent = `Editing “${editing.name}” (${file}.json). Nothing is announced on Discord when you save.`;
        editBanner.hidden = false;
        submitButton.textContent = 'Save changes';
        cancelEditButton.hidden = false;
        deleteButton.hidden = false;
        if (previewButton) previewButton.hidden = true;
        if (announceOption) announceOption.hidden = true;
        refresh();
        setStatus(formStatus, 'info', '');
        levelForm.scrollIntoView({ behavior: 'smooth', block: 'start' });
        field('name').focus();
    }

    function leaveEdit() {
        editing = null;
        field('file').readOnly = false;
        editBanner.hidden = true;
        submitButton.textContent = cfg.addLabel;
        cancelEditButton.hidden = true;
        deleteButton.hidden = true;
        if (previewButton) previewButton.hidden = false;
        if (announceOption) announceOption.hidden = false;
        clearForm();
    }

    async function handleLoadEntry() {
        if (busy || !session || !editSelect.value) return;
        busy = true;
        editLoad.disabled = true;
        setStatus(editStatus, 'info', 'Loading…');
        const { status, data } = await callWorker('/entry', { list: cfg.list, file: editSelect.value }, session.token);
        busy = false;
        editLoad.disabled = false;

        if (status === 200 && data.ok && data.level) {
            setStatus(editStatus, '', '');
            enterEdit(data.level, editSelect.value, data.blob);
        } else if (status === 401) {
            showLocked('error', data.error || 'Your session ended. Enter a new code to continue.');
        } else if (status === 0) {
            setStatus(editStatus, 'error', UNREACHABLE);
        } else {
            setStatus(editStatus, 'error', data.error || 'Could not load that entry.');
        }
    }

    async function saveEdit() {
        const { level, errors } = readForm();
        showFieldErrors(errors);
        if (Object.keys(errors).length) {
            setStatus(formStatus, 'error', 'Some fields need fixing.');
            focusFirstInvalid(errors);
            return;
        }

        busy = true;
        submitButton.disabled = true;
        setStatus(formStatus, 'info', 'Saving to GitHub…');
        const { status, data } = await callWorker('/update', { list: cfg.list, file: editing.file, blob: editing.blob, level }, session.token);
        busy = false;
        submitButton.disabled = false;

        if (status === 200 && data.ok) {
            const name = level.name;
            leaveEdit();
            formStatus.dataset.state = 'success';
            formStatus.textContent = `Saved changes to “${name}”. It shows up once the site rebuilds from GitHub. `;
            appendCommitLink(data);
            entries = null;
            loadEntries();
        } else if (status === 401) {
            showLocked('error', data.error || 'Your session ended. Enter a new code to continue. Your form is kept.');
        } else if (status === 400 && data.fields) {
            showFieldErrors(data.fields);
            setStatus(formStatus, 'error', data.error || 'Some fields need fixing.');
            focusFirstInvalid(data.fields);
        } else if (status === 0) {
            setStatus(formStatus, 'error', UNREACHABLE);
        } else {
            // includes 409: the file changed after it was opened, so nothing was overwritten
            setStatus(formStatus, 'error', data.error || 'Something went wrong. Nothing was changed.');
        }
    }

    async function handleDelete() {
        if (busy || !session || !editing) return;
        if (!window.confirm(`Delete “${editing.name}”? This removes it from the list and deletes its file.`)) return;

        busy = true;
        deleteButton.disabled = true;
        setStatus(formStatus, 'info', 'Deleting…');
        const { status, data } = await callWorker('/delete', { list: cfg.list, file: editing.file, blob: editing.blob }, session.token);
        busy = false;
        deleteButton.disabled = false;

        if (status === 200 && data.ok) {
            const name = editing.name;
            leaveEdit();
            formStatus.dataset.state = 'success';
            formStatus.textContent = `Deleted “${name}”. `;
            appendCommitLink(data);
            entries = null;
            loadEntries();
        } else if (status === 401) {
            showLocked('error', data.error || 'Your session ended. Enter a new code to continue.');
        } else if (status === 0) {
            setStatus(formStatus, 'error', UNREACHABLE);
        } else {
            setStatus(formStatus, 'error', data.error || 'Something went wrong. Nothing was deleted.');
        }
    }

    /* ---------- SCLP lookup (towers) ---------- */

    // Fills the rating box with the tower's rating from SCLP. Towers that aren't on SCLP keep a typed-in rating.
    async function handleSclpLookup() {
        const name = field('name').value.trim();
        if (!name) {
            setStatus(sclpStatus, 'error', 'Type the tower name first.');
            return;
        }
        const lookup = field('sclp')?.value.trim() || name;
        setStatus(sclpStatus, 'info', 'Looking it up…');
        let response;
        try {
            response = await fetch(`${WORKER_URL.replace(/\/+$/, '')}/sclp?name=${encodeURIComponent(lookup)}`);
        } catch {
            setStatus(sclpStatus, 'error', UNREACHABLE);
            return;
        }
        let data = {};
        try { data = await response.json(); } catch { /* not JSON */ }

        if (response.ok && data.found && /^\d{1,3}(\.\d{1,2})?$/.test(String(data.rating))) {
            field('rating').value = String(data.rating);
            setStatus(sclpStatus, 'success', `Found on SCLP: ${data.rating}`);
            refresh();
        } else if (response.ok) {
            setStatus(sclpStatus, 'info', 'Not on SCLP. Type the rating yourself if you want one shown.');
        } else {
            setStatus(sclpStatus, 'error', data.error || 'Could not reach SCLP right now.');
        }
    }

    /* ---------- Start up ---------- */

    function init() {
        if (!/^https?:\/\//.test(WORKER_URL)) {
            lockCard.hidden = true;
            setupCard.hidden = false;
            return;
        }

        const hint = $('score-hint');
        if (hint && typeof SCORE_WEIGHTS !== 'undefined') {
            hint.textContent = 'Overall = ' + Object.keys(SCORE_WEIGHTS)
                .map(key => `${SCORE_LABELS[key]} ${SCORE_WEIGHTS[key] * 10}%`)
                .join(' + ');
        }

        unlockForm.addEventListener('submit', handleUnlock);
        levelForm.addEventListener('submit', handleSubmit);
        previewButton?.addEventListener('click', handlePreview);
        cancelEditButton?.addEventListener('click', () => { leaveEdit(); setStatus(formStatus, 'info', 'Edit cancelled. Nothing was changed.'); });
        deleteButton?.addEventListener('click', handleDelete);
        editLoad?.addEventListener('click', handleLoadEntry);
        editSearch?.addEventListener('input', renderEntryOptions);
        editSelect?.addEventListener('dblclick', handleLoadEntry);
        editDetails?.addEventListener('toggle', () => { if (editDetails.open) loadEntries(); });
        sclpButton?.addEventListener('click', handleSclpLookup);
        lockButton.addEventListener('click', () => showLocked('info', 'Locked. Enter a new code to unlock again.'));

        levelForm.addEventListener('input', event => {
            const key = event.target.id.replace(/^f-/, '').replace(/-[hms]$/, '');
            if (key === 'file') fileTouched = event.target.value.trim() !== '';
            const message = $(`e-${key}`);
            if (message && !message.hidden) {
                message.hidden = true;
                message.textContent = '';
                event.target.removeAttribute('aria-invalid');
            }
            // A preview describes the form as it was, so it goes away once the form changes.
            if (announceBox.dataset.kind === 'preview') announceBox.hidden = true;
            refresh();
        });

        // Timers can pause while a tab is hidden, so check the clock when it comes back.
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden && session && Date.now() >= session.exp) {
                showLocked('error', 'Your session ended. Enter a new code to keep working.');
            }
        });

        const existing = loadSession();
        if (existing) showUnlocked(existing);
        else refresh();
    }

    document.addEventListener('DOMContentLoaded', init);
})();
