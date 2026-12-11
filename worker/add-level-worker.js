/**
 * Add Level worker for lxnarmoon-website (Cloudflare Workers, module syntax).
 *
 * The website is static, so it can't safely hold a GitHub token or check a login.
 * This worker does both: it checks a Google Authenticator code, then commits the new
 * level file and the updated index to GitHub in a single commit.
 *
 *   POST /login    { code }                   -> { token, expiresAt }
 *   POST /levels   { list, level, file? }     -> { ok, file, commit, url, discord, announcement? }   (Bearer token)
 *   POST /preview  { list, level, file? }     -> { ok, announcement, webhook }   (Bearer token; saves and posts nothing)
 *   POST /entries  { list }                   -> { entries: [{ file, name, acronym? }] }   (Bearer token)
 *   POST /entry    { list, file }             -> { level, blob }                           (Bearer token)
 *   POST /update   { list, file, blob, level } -> { ok, commit, url }                      (Bearer token)
 *   POST /wishlist/read {}                    -> { wishlist, blob }   (Bearer token; the To Do List page's edit mode)
 *   POST /wishlist/save { wishlist, blob }    -> { ok, commit, url }  (Bearer token; blob = version that was read, else 409)
 *   POST /delete   { list, file, blob }       -> { ok, commit, url }                       (Bearer token)
 *   GET  /sclp?name=Tower+Name                -> { found, rating }   (public: reads the SCLP sheet)
 *
 * Lists: edl holds levels in data/, towers holds towers in data/towers/.
 *
 * After a level is added to the EDL list, the worker also posts a changelog message to Discord
 * (placements by difficulty, score and attempts). Send `announce: false` to skip it ('declined'). `discord` says what happened: 'sent',
 * 'skipped' (no webhook set up) or 'failed'. The level is saved either way; when the post
 * fails, `announcement` holds the message so it can be posted by hand.
 *
 * Setup steps are in worker/README.md. Nothing secret lives in this file.
 *
 * Settings (Cloudflare dashboard -> your Worker -> Settings):
 *   TOTP_SECRET          secret    base32 key shared with your Authenticator app
 *   GITHUB_TOKEN         secret    fine-grained token, this repo only, Contents: read and write
 *   ALLOWED_ORIGIN       variable  site origin(s), comma separated, e.g. https://you.github.io
 *   RATE_LIMIT           KV binding used for lockouts and one-time-use codes
 *   DISCORD_WEBHOOK_URL  secret    optional, the changelog channel's webhook address
 *   DISCORD_ROLE_ID      variable  optional, role pinged under level posts (defaults to EDS Changelog)
 *   DISCORD_TOWER_ROLE_ID variable optional, role pinged under tower posts (defaults to the towers role)
 *   SCLP_SHEET_ID / SCLP_SHEET_GID  variables, optional, which sheet the SCLP lookup reads
 *   GITHUB_REPO          variable  optional, defaults to the repo below
 *   GITHUB_BRANCH        variable  optional, defaults to main
 */

const DEFAULT_REPO = 'lxnarmoon/lxnarmoon-website';
const DEFAULT_BRANCH = 'main';
// Where each list keeps its files. A list's index is always data/_<list>.json.
const LISTS = {
    edl: { kind: 'level', dir: 'data' },
    towers: { kind: 'tower', dir: 'data/towers' }
};
const listConfig = name => (typeof name === 'string' && Object.hasOwn(LISTS, name) ? LISTS[name] : null);

const TOTP_STEP_MS = 30_000;
const SESSION_MS = 30 * 60_000;

// Lockouts. The code is only 6 digits, so guessing has to be slow:
// 5 misses lock one address for 15 minutes, 20 misses lock everyone for an hour.
const IP_FAIL_LIMIT = 5;
const IP_FAIL_WINDOW_S = 15 * 60;
const GLOBAL_FAIL_LIMIT = 20;
const GLOBAL_FAIL_WINDOW_S = 60 * 60;

const MAX_BODY_CHARS = 20_000;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

class HttpError extends Error {
    constructor(status, message, extra = {}) {
        super(message);
        this.status = status;
        this.extra = extra;
    }
}

export default {
    async fetch(request, env) {
        try {
            return await handle(request, env);
        } catch (error) {
            if (error instanceof HttpError) {
                return json(error.status, { error: error.message, ...error.extra }, request, env);
            }
            console.error('Unexpected error', error);
            return json(500, { error: 'Something went wrong on the server.' }, request, env);
        }
    }
};

/* ---------- Routing, CORS, responses ---------- */

async function handle(request, env) {
    const origins = allowedOrigins(env);
    const origin = request.headers.get('Origin');

    // Browsers always send Origin on cross-site requests. A site that isn't listed gets nothing.
    // (This is a courtesy check; the authenticator code is what actually protects writes.)
    if (origin && !origins.includes(origin)) {
        throw new HttpError(403, 'This site is not allowed to use the Add Level service.');
    }

    if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }
    const route = new URL(request.url).pathname.replace(/\/+$/, '');

    // Public, read-only: the SCLP rating of a tower, for the towers page.
    if (request.method === 'GET' && route === '/sclp') {
        return json(200, await sclpLookup(request, env), request, env);
    }

    if (request.method !== 'POST') {
        throw new HttpError(405, 'Use POST.');
    }

    requireConfig(env);

    if (route === '/login') return json(200, await login(request, env), request, env);
    if (route === '/levels') return json(200, await addLevel(request, env), request, env);
    if (route === '/preview') return json(200, await previewAnnouncement(request, env), request, env);
    if (route === '/entries') return json(200, await listEntries(request, env), request, env);
    if (route === '/entry') return json(200, await readEntry(request, env), request, env);
    if (route === '/update') return json(200, await updateEntry(request, env), request, env);
    if (route === '/delete') return json(200, await deleteEntry(request, env), request, env);
    if (route === '/wishlist/read') return json(200, await readWishlist(request, env), request, env);
    if (route === '/wishlist/save') return json(200, await saveWishlist(request, env), request, env);
    throw new HttpError(404, 'Not found.');
}

function allowedOrigins(env) {
    return String(env.ALLOWED_ORIGIN || '')
        .split(',')
        .map(value => value.trim().replace(/\/+$/, ''))
        .filter(Boolean);
}

function corsHeaders(request, env) {
    const origin = request.headers.get('Origin');
    if (origin && allowedOrigins(env).includes(origin)) {
        return {
            'Access-Control-Allow-Origin': origin,
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization',
            'Access-Control-Max-Age': '600',
            'Vary': 'Origin'
        };
    }
    return { 'Vary': 'Origin' };
}

function json(status, body, request, env) {
    return new Response(JSON.stringify(body), {
        status,
        headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
            ...corsHeaders(request, env)
        }
    });
}

// Fail closed: if anything needed for security is missing, refuse instead of guessing.
function requireConfig(env) {
    const missing = ['TOTP_SECRET', 'GITHUB_TOKEN', 'RATE_LIMIT'].filter(key => !env[key]);
    if (missing.length) {
        console.error('Add Level worker is missing settings:', missing.join(', '));
        throw new HttpError(500, 'The Add Level service is not fully set up yet.');
    }
}

async function readJson(request, limit = MAX_BODY_CHARS) {
    if (Number(request.headers.get('Content-Length')) > limit) {
        throw new HttpError(413, 'That request is too large.');
    }
    const text = await request.text();
    if (text.length > limit) {
        throw new HttpError(413, 'That request is too large.');
    }
    try {
        const value = JSON.parse(text);
        if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch {
        // falls through to the error below
    }
    throw new HttpError(400, 'The request body must be a JSON object.');
}

/* ---------- Authenticator code (TOTP, RFC 6238) ---------- */

function base32Decode(input) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    const clean = String(input).toUpperCase().replace(/[\s=-]+/g, '');
    const bytes = [];
    let bits = 0;
    let value = 0;

    for (const char of clean) {
        const index = alphabet.indexOf(char);
        if (index === -1) throw new Error('TOTP_SECRET is not valid base32.');
        value = ((value << 5) | index) & 0xfff;
        bits += 5;
        if (bits >= 8) {
            bytes.push((value >>> (bits - 8)) & 0xff);
            bits -= 8;
        }
    }
    return new Uint8Array(bytes);
}

async function hotp(key, counter) {
    const message = new ArrayBuffer(8);
    new DataView(message).setBigUint64(0, BigInt(counter));
    const digest = new Uint8Array(await crypto.subtle.sign('HMAC', key, message));
    const offset = digest[19] & 0x0f;
    const binary =
        ((digest[offset] & 0x7f) << 24) |
        (digest[offset + 1] << 16) |
        (digest[offset + 2] << 8) |
        digest[offset + 3];
    return String(binary % 1_000_000).padStart(6, '0');
}

function safeEqual(a, b) {
    if (a.length !== b.length) return false;
    let difference = 0;
    for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return difference === 0;
}

// Accepts the code for the current 30 second step and one step either side (clock drift).
// Returns the matching step number, or null. All three are always compared.
async function findTotpStep(secret, code, nowMs) {
    const key = await crypto.subtle.importKey(
        'raw', base32Decode(secret), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']
    );
    const current = Math.floor(nowMs / TOTP_STEP_MS);
    let match = null;
    for (const step of [current - 1, current, current + 1]) {
        if (safeEqual(await hotp(key, step), code)) match = step;
    }
    return match;
}

/* ---------- Lockouts ---------- */

async function readCounter(env, key, now) {
    const stored = await env.RATE_LIMIT.get(key, 'json');
    if (stored && Number.isFinite(stored.count) && stored.resetAt > now) return stored;
    return { count: 0, resetAt: 0 };
}

async function recordFailure(env, key, state, now, windowSeconds) {
    const resetAt = state.count > 0 ? state.resetAt : now + windowSeconds * 1000;
    const ttl = Math.max(60, Math.ceil((resetAt - now) / 1000));
    await env.RATE_LIMIT.put(key, JSON.stringify({ count: state.count + 1, resetAt }), { expirationTtl: ttl });
}

function lockedOut(resetAt, now) {
    const seconds = Math.max(1, Math.ceil((resetAt - now) / 1000));
    return new HttpError(429, 'Too many wrong codes. Try again later.', { retryAfter: seconds });
}

/* ---------- Sessions ---------- */

function base64urlEncode(bytes) {
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64urlDecode(text) {
    const padded = text.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(text.length / 4) * 4, '=');
    return Uint8Array.from(atob(padded), char => char.charCodeAt(0));
}

// The session key is derived from the authenticator secret, so there is no second secret to manage.
async function sessionKey(env) {
    const root = await crypto.subtle.importKey(
        'raw', encoder.encode(env.TOTP_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
    );
    const derived = await crypto.subtle.sign('HMAC', root, encoder.encode('add-level session key v1'));
    return crypto.subtle.importKey('raw', derived, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

async function issueSession(env, now) {
    const expiresAt = now + SESSION_MS;
    const payload = base64urlEncode(encoder.encode(JSON.stringify({ exp: expiresAt })));
    const signature = new Uint8Array(await crypto.subtle.sign('HMAC', await sessionKey(env), encoder.encode(payload)));
    return { token: `${payload}.${base64urlEncode(signature)}`, expiresAt };
}

async function requireSession(request, env) {
    const header = request.headers.get('Authorization') || '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const [payload, signature] = token.split('.');
    const unlockAgain = new HttpError(401, 'Please unlock again with a new code.');
    if (!payload || !signature) throw unlockAgain;

    let valid = false;
    try {
        valid = await crypto.subtle.verify(
            'HMAC', await sessionKey(env), base64urlDecode(signature), encoder.encode(payload)
        );
    } catch {
        valid = false;
    }
    if (!valid) throw unlockAgain;

    let expiresAt;
    try {
        expiresAt = JSON.parse(decoder.decode(base64urlDecode(payload))).exp;
    } catch {
        throw unlockAgain;
    }
    if (!Number.isFinite(expiresAt) || Date.now() >= expiresAt) {
        throw new HttpError(401, 'Your session ended. Unlock again with a new code.');
    }
}

/* ---------- POST /login ---------- */

async function login(request, env) {
    const body = await readJson(request);
    const code = typeof body.code === 'string' ? body.code.replace(/\s+/g, '') : '';
    const now = Date.now();
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';

    const ipKey = `fail:ip:${ip}`;
    const globalKey = 'fail:global';
    const [ipState, globalState] = await Promise.all([
        readCounter(env, ipKey, now),
        readCounter(env, globalKey, now)
    ]);

    // Checked before the code is looked at, so a locked-out guesser never learns whether a guess was right.
    if (globalState.count >= GLOBAL_FAIL_LIMIT) throw lockedOut(globalState.resetAt, now);
    if (ipState.count >= IP_FAIL_LIMIT) throw lockedOut(ipState.resetAt, now);

    let step = null;
    if (/^\d{6}$/.test(code)) {
        try {
            step = await findTotpStep(env.TOTP_SECRET, code, now);
        } catch (error) {
            console.error('TOTP check failed', error.message);
            throw new HttpError(500, 'The Add Level service is not fully set up yet.');
        }
    }

    if (step === null) {
        await Promise.all([
            recordFailure(env, ipKey, ipState, now, IP_FAIL_WINDOW_S),
            recordFailure(env, globalKey, globalState, now, GLOBAL_FAIL_WINDOW_S)
        ]);
        throw new HttpError(401, 'That code is not valid.');
    }

    // Each code works once. Reusing one (or an older one) is refused.
    const lastStep = Number(await env.RATE_LIMIT.get('totp:last-step')) || 0;
    if (step <= lastStep) {
        throw new HttpError(401, 'That code was already used. Wait for the next one.');
    }
    await env.RATE_LIMIT.put('totp:last-step', String(step), { expirationTtl: 300 });
    await env.RATE_LIMIT.delete(ipKey);

    return issueSession(env, now);
}

/* ---------- Level validation ---------- */

function toNumber(value) {
    if (typeof value === 'number') return value;
    if (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim())) return Number(value.trim());
    return NaN;
}

function slugify(name, id) {
    const slug = String(name)
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 60)
        .replace(/_+$/g, '');
    return slug || (typeof id === 'number' ? `level_${id}` : String(id || 'level'));
}

// Same rules as getYouTubeId in script/script.js.
function isYouTubeLink(url) {
    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        return false;
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;

    const host = parsed.hostname.replace(/^(www|m)\./, '');
    let id = null;
    if (host === 'youtu.be') {
        id = parsed.pathname.slice(1).split('/')[0];
    } else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
        if (parsed.pathname === '/watch') {
            id = parsed.searchParams.get('v');
        } else {
            const match = parsed.pathname.match(/^\/(?:embed|shorts|live)\/([^/?]+)/);
            if (match) id = match[1];
        }
    }
    return Boolean(id) && /^[A-Za-z0-9_-]{11}$/.test(id);
}

// Reads typed fields out of untrusted input, collecting a message per bad field.
function makeReaders(source, errors) {
    const blank = raw => raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '');

    const text = (key, { required = false, max }) => {
        const raw = source[key];
        if (blank(raw)) {
            if (required) errors[key] = 'Required.';
            return undefined;
        }
        if (typeof raw !== 'string') {
            errors[key] = 'Must be text.';
            return undefined;
        }
        const value = raw.replace(/\r\n?/g, '\n').trim();
        if (value.length > max) {
            errors[key] = `Keep this under ${max} characters.`;
            return undefined;
        }
        return value;
    };

    const whole = (key, { required = false, min, max }) => {
        const raw = source[key];
        if (blank(raw)) {
            if (required) errors[key] = 'Required.';
            return undefined;
        }
        const value = toNumber(raw);
        if (!Number.isInteger(value) || value < min || value > max) {
            errors[key] = `Use a whole number from ${min.toLocaleString('en-US')} to ${max.toLocaleString('en-US')}.`;
            return undefined;
        }
        return value;
    };

    // A number with at most `places` decimals, between min and max.
    const decimal = (key, { min, max, places, message }) => {
        const raw = source[key];
        if (blank(raw)) return undefined;
        const value = toNumber(raw);
        if (!Number.isFinite(value) || value < min || value > max || Math.abs(value * 10 ** places - Math.round(value * 10 ** places)) > 1e-9) {
            errors[key] = message;
            return undefined;
        }
        return value;
    };

    // Difficulty is kept as text ("14.10") so trailing zeros survive.
    const difficulty = key => {
        const raw = typeof source[key] === 'number' ? String(source[key]) : source[key];
        const value = typeof raw === 'string' ? raw.trim() : '';
        if (!value) return { missing: true };
        if (!/^\d{1,3}(\.\d{1,4})?$/.test(value) || Number(value) <= 0 || Number(value) > 100) return { bad: true };
        return { value };
    };

    return { text, whole, decimal, difficulty, blank };
}

function checkFileName(requestedFile, fallbackName) {
    let file = requestedFile;
    if (file === undefined || file === null || file === '') file = fallbackName;
    return typeof file === 'string' && file.length <= 60 && /^[a-z0-9]+(_[a-z0-9]+)*$/.test(file)
        ? { file }
        : { file, error: 'Use lowercase letters, numbers and single underscores, like my_level.' };
}

function sourceOf(input) {
    return input && typeof input === 'object' && !Array.isArray(input) ? input : {};
}

// Builds a clean level object from untrusted input. Only known fields are copied, in the same
// order as data/cognition.json, so nothing extra can be written to the repository.
function validateLevel(input, requestedFile) {
    const source = sourceOf(input);
    const errors = {};
    const level = {};
    const { text, whole, difficulty: readDifficulty } = makeReaders(source, errors);

    const name = text('name', { required: true, max: 100 });
    if (name !== undefined) level.name = name;

    const creator = text('creator', { required: true, max: 100 });
    if (creator !== undefined) level.creator = creator;

    const id = whole('id', { required: true, min: 1, max: 2_147_483_647 });
    if (id !== undefined) level.id = id;

    const difficulty = readDifficulty('diffRating');
    if (difficulty.missing) errors.diffRating = 'Required.';
    else if (difficulty.bad) errors.diffRating = 'Use a number like 14.15.';
    else level.diffRating = difficulty.value;

    const video = text('video', { max: 200 });
    if (video !== undefined) {
        if (isYouTubeLink(video)) level.video = video;
        else errors.video = 'Use a YouTube link (youtu.be, youtube.com/watch, /shorts, /embed or /live).';
    }

    const comments = text('comments', { max: 2000 });
    if (comments !== undefined) level.comments = comments;

    for (const key of ['gameplay', 'deco', 'song']) {
        const score = whole(key, { required: true, min: 0, max: 100 });
        if (score !== undefined) level[key] = score;
    }

    const attempts = whole('attempts', { min: 0, max: 1_000_000_000 });
    if (attempts !== undefined) level.attempts = attempts;

    const rawFail = source.worstFail;
    if (rawFail !== undefined && rawFail !== null && !(typeof rawFail === 'string' && rawFail.trim() === '')) {
        const worstFail = toNumber(rawFail);
        if (!Number.isFinite(worstFail) || worstFail < 0 || worstFail > 100) {
            errors.worstFail = 'Use a percentage from 0 to 100.';
        } else {
            level.worstFail = worstFail;
        }
    }

    const fileCheck = checkFileName(requestedFile, slugify(level.name ?? '', level.id));
    if (fileCheck.error) errors.file = fileCheck.error;

    return { level, file: fileCheck.file, errors: Object.keys(errors).length ? errors : null };
}

function isHttpUrl(value) {
    try {
        const url = new URL(value);
        return url.protocol === 'https:' || url.protocol === 'http:';
    } catch {
        return false;
    }
}

// A real calendar date written as YYYY-MM-DD.
function isRealDate(value) {
    const match = typeof value === 'string' ? value.match(/^(\d{4})-(\d{2})-(\d{2})$/) : null;
    if (!match) return false;
    const [year, month, day] = match.slice(1).map(Number);
    const check = new Date(Date.UTC(year, month - 1, day));
    return year >= 2000 && year <= 2100
        && check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
}

const MAX_TOWER_SECONDS = 999 * 3600 + 59 * 60 + 59;

// Same idea for a tower. Only name and difficulty are required; the rest are optional.
function validateTower(input, requestedFile) {
    const source = sourceOf(input);
    const errors = {};
    const tower = {};
    const { text, whole, decimal, difficulty: readDifficulty } = makeReaders(source, errors);

    const name = text('name', { required: true, max: 100 });
    if (name !== undefined) tower.name = name;

    const acronym = text('acronym', { max: 30 });
    if (acronym !== undefined) tower.acronym = acronym;

    const difficulty = readDifficulty('diffRating');
    if (difficulty.missing) errors.diffRating = 'Required.';
    else if (difficulty.bad) errors.diffRating = 'Use a number like 7.69.';
    else tower.diffRating = difficulty.value;

    const enjoyment = decimal('enjoyment', { min: 0, max: 10, places: 2, message: 'Use a number from 0 to 10 (up to 2 decimals).' });
    if (enjoyment !== undefined) tower.enjoyment = enjoyment;

    const game = text('game', { max: 30 });
    if (game !== undefined) tower.game = game;

    const gameLink = text('gameLink', { max: 300 });
    if (gameLink !== undefined) {
        if (isHttpUrl(gameLink)) tower.gameLink = gameLink;
        else errors.gameLink = 'Use a full web address starting with https://.';
    }

    const sclp = text('sclp', { max: 100 });
    if (sclp !== undefined) tower.sclp = sclp;

    // The SCLP / in-game rating typed by hand, for towers that aren't on SCLP. Kept as text.
    const rating = readDifficulty('rating');
    if (rating.bad) errors.rating = 'Use a number like 8.69.';
    else if (!rating.missing) tower.rating = rating.value;

    const seconds = whole('completionSeconds', { min: 0, max: MAX_TOWER_SECONDS });
    if (seconds !== undefined) tower.completionSeconds = seconds;

    const date = text('completionDate', { max: 10 });
    if (date !== undefined) {
        if (isRealDate(date)) tower.completionDate = date;
        else errors.completionDate = 'Use a real date.';
    }

    const video = text('video', { max: 200 });
    if (video !== undefined) {
        if (isYouTubeLink(video)) tower.video = video;
        else errors.video = 'Use a YouTube link (youtu.be, youtube.com/watch, /shorts, /embed or /live).';
    }

    const comments = text('comments', { max: 2000 });
    if (comments !== undefined) tower.comments = comments;

    const fileCheck = checkFileName(requestedFile, slugify(tower.name ?? '', 'tower'));
    if (fileCheck.error) errors.file = fileCheck.error;

    return { level: tower, file: fileCheck.file, errors: Object.keys(errors).length ? errors : null };
}

// Picks the right validator for a list.
function validateEntry(config, input, requestedFile) {
    return config.kind === 'tower' ? validateTower(input, requestedFile) : validateLevel(input, requestedFile);
}

/* ---------- POST /levels ---------- */

async function addLevel(request, env) {
    await requireSession(request, env);
    const body = await readJson(request);

    const config = listConfig(body.list);
    if (!config) {
        throw new HttpError(400, 'Unknown list.');
    }

    const { level, file, errors } = validateEntry(config, body.level, body.file);
    if (errors) {
        throw new HttpError(400, 'Some fields need fixing.', { fields: errors });
    }
    const announce = wantsAnnouncement(body);

    const saved = await commitLevel(env, { list: body.list, config, file, level });

    // The entry is already committed, so nothing below may undo it or throw.
    if (body.list === 'edl' || body.list === 'towers') {
        Object.assign(saved.result, announce ? await announceEntry(env, body.list, { ...saved, level }) : { discord: 'declined' });
    }
    return saved.result;
}

// The Add page's "Don't post this to Discord" box sends announce: false. Anything else (including leaving it out) announces as usual.
function wantsAnnouncement(body) {
    if (body.announce === undefined) return true;
    if (typeof body.announce !== 'boolean') throw new HttpError(400, 'announce must be true or false.');
    return body.announce;
}

/* ---------- GitHub ---------- */

async function github(env, path, { method = 'GET', body, okStatuses = [] } = {}) {
    const response = await fetch(`https://api.github.com${path}`, {
        method,
        headers: {
            'Authorization': `Bearer ${env.GITHUB_TOKEN}`,
            'Accept': 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'lxnarmoon-add-level',
            ...(body ? { 'Content-Type': 'application/json' } : {})
        },
        body: body ? JSON.stringify(body) : undefined
    });

    if (response.ok || okStatuses.includes(response.status)) return response;

    console.error('GitHub error', method, path, response.status, (await response.text()).slice(0, 300));
    if (response.status === 401 || response.status === 403) {
        throw new HttpError(502, 'GitHub refused the request. Check the token and its permissions.');
    }
    throw new HttpError(502, `GitHub returned an error (${response.status}).`);
}

function decodeBase64Utf8(value) {
    const binary = atob(String(value).replace(/\s/g, ''));
    return decoder.decode(Uint8Array.from(binary, char => char.charCodeAt(0)));
}

function repoInfo(env) {
    const repo = env.GITHUB_REPO || DEFAULT_REPO;
    return { repo, branch: env.GITHUB_BRANCH || DEFAULT_BRANCH, base: `/repos/${repo}` };
}

async function readHead(env) {
    const { repo, branch, base } = repoInfo(env);
    const ref = await (await github(env, `${base}/git/ref/heads/${branch}`)).json();
    const headSha = ref.object.sha;
    const head = await (await github(env, `${base}/git/commits/${headSha}`)).json();
    return { repo, branch, base, headSha, treeSha: head.tree.sha };
}

// The list's index as it is at one commit: a plain array of file names.
async function readIndex(env, state, list) {
    const indexPath = `data/_${list}.json`;
    const response = await github(env, `${state.base}/contents/${indexPath}?ref=${state.headSha}`, { okStatuses: [404] });
    if (response.status === 404) {
        throw new HttpError(500, `${indexPath} was not found in the repository.`);
    }
    let index = null;
    try {
        index = JSON.parse(decodeBase64Utf8((await response.json()).content));
    } catch {
        index = null;
    }
    if (!Array.isArray(index) || !index.every(entry => typeof entry === 'string')) {
        throw new HttpError(500, `${indexPath} is not a plain list of file names, so it was left alone.`);
    }
    return index;
}

// One file at one commit: its text and git blob id, or null when it doesn't exist.
async function readFileAt(env, state, path) {
    const response = await github(env, `${state.base}/contents/${path}?ref=${state.headSha}`, { okStatuses: [404] });
    if (response.status === 404) return null;
    const body = await response.json();
    if (Array.isArray(body) || typeof body.content !== 'string') return null;
    return { text: decodeBase64Utf8(body.content), blob: body.sha };
}

// Writes `files` ({ path, content } to save, or { path, remove: true } to delete) as one commit.
async function createCommit(env, state, files, message) {
    const tree = await (await github(env, `${state.base}/git/trees`, {
        method: 'POST',
        body: {
            base_tree: state.treeSha,
            tree: files.map(({ path, content, remove }) => (remove
                ? { path, mode: '100644', type: 'blob', sha: null }
                : { path, mode: '100644', type: 'blob', content }))
        }
    })).json();

    const commit = await (await github(env, `${state.base}/git/commits`, {
        method: 'POST',
        body: { message, tree: tree.sha, parents: [state.headSha] }
    })).json();

    const update = await github(env, `${state.base}/git/refs/heads/${state.branch}`, {
        method: 'PATCH',
        body: { sha: commit.sha, force: false },
        okStatuses: [422]
    });
    if (update.status === 422) {
        throw new HttpError(409, 'The repository changed while saving. Nothing was changed; please try again.');
    }
    return commit;
}

const oneLine = text => String(text).replace(/[\r\n]+/g, ' ').slice(0, 100);

async function commitLevel(env, { list, config, file, level }) {
    const state = await readHead(env);
    const levelPath = `${config.dir}/${file}.json`;

    // Never overwrite an existing entry.
    if (await readFileAt(env, state, levelPath)) {
        throw new HttpError(409, `${levelPath} already exists. Choose a different file name.`, {
            fields: { file: 'That file name is already taken.' }
        });
    }

    const index = await readIndex(env, state, list);

    // The list as it was before this entry, used afterwards to work out where it placed.
    const entries = [...index];

    const files = [{ path: levelPath, content: JSON.stringify(level, null, 4) + '\n' }];
    // An entry may already exist without a file (a placeholder). Then only the file is added.
    if (!index.some(entry => entry.replace(/\.json$/, '') === file)) {
        index.push(file);
        files.push({ path: `data/_${list}.json`, content: JSON.stringify(index, null, 4) + '\n' });
    }

    const noun = config.kind === 'tower' ? 'tower' : 'level';
    const commit = await createCommit(env, state, files,
        `${oneLine(`Add ${noun}: ${level.name}`)}\n\nAdded to the ${list.toUpperCase()} list from the Add page.`);

    return {
        result: { ok: true, file: levelPath, list, commit: commit.sha, url: commit.html_url },
        repo: state.repo,
        headSha: state.headSha,
        entries,
        dir: config.dir
    };
}

/* ---------- Editing: list, read, update and delete existing entries ---------- */

const bareName = entry => entry.replace(/\.json$/, '');

function requireListAndFile(body) {
    const config = listConfig(body.list);
    if (!config) throw new HttpError(400, 'Unknown list.');
    const file = typeof body.file === 'string' ? body.file : '';
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(file) || file.includes('..')) {
        throw new HttpError(400, 'That file name is not valid.');
    }
    return { config, file: bareName(file) };
}

// POST /entries { list } -> { entries: [{ file, name, acronym? }] }
async function listEntries(request, env) {
    await requireSession(request, env);
    const body = await readJson(request);
    const config = listConfig(body.list);
    if (!config) throw new HttpError(400, 'Unknown list.');

    const state = await readHead(env);
    const index = await readIndex(env, state, body.list);
    let loaded;
    try {
        loaded = await fetchExistingLevels(env, state.repo, state.headSha, index, config.dir);
    } catch (error) {
        console.error('Reading entries failed:', redact(error?.message, [env.GITHUB_TOKEN]));
        throw new HttpError(502, 'Could not read the list from GitHub.');
    }

    const entries = loaded.map(({ file, level }) => ({
        file,
        name: typeof level.name === 'string' ? level.name : file,
        ...(typeof level.acronym === 'string' && level.acronym ? { acronym: level.acronym } : {})
    })).sort((a, b) => NAME_COLLATOR.compare(a.name, b.name));
    return { ok: true, entries };
}

// POST /entry { list, file } -> { level, blob }
async function readEntry(request, env) {
    await requireSession(request, env);
    const { config, file } = requireListAndFile(await readJson(request));
    const state = await readHead(env);
    const found = await readFileAt(env, state, `${config.dir}/${file}.json`);
    if (!found) throw new HttpError(404, 'That entry was not found.');

    let level;
    try {
        level = JSON.parse(found.text);
    } catch {
        throw new HttpError(500, 'That file is not valid JSON, so it cannot be edited here.');
    }
    return { ok: true, level, blob: found.blob };
}

// POST /update { list, file, blob, level } -> { ok, commit, url }
async function updateEntry(request, env) {
    await requireSession(request, env);
    const body = await readJson(request);
    const { config, file } = requireListAndFile(body);

    const { level, errors } = validateEntry(config, body.level, file);
    if (errors) throw new HttpError(400, 'Some fields need fixing.', { fields: errors });
    if (typeof body.blob !== 'string' || !/^[0-9a-f]{40}$/.test(body.blob)) throw new HttpError(400, 'Reload the entry and try again.');

    const state = await readHead(env);
    const path = `${config.dir}/${file}.json`;
    const current = await readFileAt(env, state, path);
    if (!current) throw new HttpError(404, 'That entry was not found.');
    // Somebody (or another tab) changed it since it was loaded: don't overwrite their change.
    if (current.blob !== body.blob) {
        throw new HttpError(409, 'This entry changed after you opened it. Reload it and apply your edit again.');
    }

    const noun = config.kind === 'tower' ? 'tower' : 'level';
    const commit = await createCommit(env, state, [{ path, content: JSON.stringify(level, null, 4) + '\n' }],
        `${oneLine(`Edit ${noun}: ${level.name}`)}\n\nEdited from the Add page. No announcement is posted for edits.`);
    return { ok: true, file: path, commit: commit.sha, url: commit.html_url };
}

// POST /delete { list, file, blob } -> { ok, commit, url }
async function deleteEntry(request, env) {
    await requireSession(request, env);
    const body = await readJson(request);
    const { config, file } = requireListAndFile(body);
    if (typeof body.blob !== 'string' || !/^[0-9a-f]{40}$/.test(body.blob)) throw new HttpError(400, 'Reload the entry and try again.');

    const state = await readHead(env);
    const path = `${config.dir}/${file}.json`;
    const current = await readFileAt(env, state, path);
    if (!current) throw new HttpError(404, 'That entry was not found.');
    if (current.blob !== body.blob) {
        throw new HttpError(409, 'This entry changed after you opened it. Reload it before deleting.');
    }

    let name = file;
    try { name = JSON.parse(current.text).name ?? file; } catch { /* keep the file name */ }

    const index = await readIndex(env, state, body.list);
    const files = [{ path, remove: true }];
    const remaining = index.filter(entry => bareName(entry) !== file);
    if (remaining.length !== index.length) {
        files.push({ path: `data/_${body.list}.json`, content: JSON.stringify(remaining, null, 4) + '\n' });
    }

    const noun = config.kind === 'tower' ? 'tower' : 'level';
    const commit = await createCommit(env, state, files, `${oneLine(`Delete ${noun}: ${name}`)}\n\nDeleted from the Add page.`);
    return { ok: true, file: path, commit: commit.sha, url: commit.html_url };
}

/* ---------- Wishlist: goals and level checklists (data/wishlist.json) ---------- */

// The page shows this file to everyone. Only this endpoint can change it, and it needs a session.
const WISHLIST_PATH = 'data/wishlist.json';
const MAX_WISHLIST_CHARS = 300_000;
const WISHLIST_LIMITS = { goals: 200, checklists: 40, items: 600 };
const WISHLIST_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

// Returns { wishlist, errors }. The wishlist is rebuilt field by field, so nothing unexpected is saved.
function validateWishlist(input) {
    const errors = [];
    const fail = message => { if (errors.length < 8) errors.push(message); };
    const isPlainObject = value => value && typeof value === 'object' && !Array.isArray(value);
    const text = (value, label, max, { required = false } = {}) => {
        const result = typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim() : '';
        if (value !== undefined && typeof value !== 'string') fail(`${label} must be text.`);
        if (required && !result) fail(`${label} is required.`);
        if (result.length > max) fail(`${label} must be ${max} characters or fewer.`);
        return result;
    };
    const wholeNumber = (value, label, min, max) => {
        if (!Number.isInteger(value) || value < min || value > max) {
            fail(`${label} must be a whole number from ${min} to ${max}.`);
            return min;
        }
        return value;
    };

    if (!isPlainObject(input)) return { wishlist: null, errors: ['The to do list must be an object.'] };
    const goalsIn = input.goals === undefined ? [] : input.goals;
    const listsIn = input.checklists === undefined ? [] : input.checklists;
    if (!Array.isArray(goalsIn) || goalsIn.length > WISHLIST_LIMITS.goals) fail(`Use at most ${WISHLIST_LIMITS.goals} goals.`);
    if (!Array.isArray(listsIn) || listsIn.length > WISHLIST_LIMITS.checklists) fail(`Use at most ${WISHLIST_LIMITS.checklists} checklists.`);
    if (errors.length) return { wishlist: null, errors };

    const seen = new Set();
    const takeId = (value, label) => {
        const id = typeof value === 'string' ? value : '';
        if (!WISHLIST_ID.test(id)) fail(`${label} has an invalid id.`);
        else if (seen.has(id)) fail(`${label} has an id that is used twice.`);
        seen.add(id);
        return id;
    };

    const goals = goalsIn.map((goal, index) => {
        const label = `Goal ${index + 1}`;
        if (!isPlainObject(goal)) { fail(`${label} is not valid.`); return null; }
        const out = {
            id: takeId(goal.id, label),
            section: text(goal.section, `${label} section`, 60, { required: true }),
            title: text(goal.title, `${label} title`, 120, { required: true }),
            type: goal.type
        };
        const details = text(goal.details, `${label} details`, 1000);
        if (!['counter', 'check', 'text'].includes(goal.type)) { fail(`${label} has an unknown type.`); return out; }

        if (goal.type === 'counter') {
            out.target = wholeNumber(goal.target, `${label} target`, 1, 100000);
            if (goal.auto === undefined || goal.auto === null) {
                out.progress = wholeNumber(goal.progress, `${label} progress`, 0, out.target);
            } else if (!isPlainObject(goal.auto) || !['top', 'count'].includes(goal.auto.kind)) {
                fail(`${label} has an invalid automatic setting.`);
            } else if (goal.auto.kind === 'count') {
                out.auto = { kind: 'count' };
            } else {
                const n = wholeNumber(goal.auto.n, `${label} top-N size`, 1, 1000);
                out.auto = { kind: 'top', n };
                out.target = n;
                if (goal.auto.minDifficulty !== undefined && goal.auto.minDifficulty !== null) {
                    const min = goal.auto.minDifficulty;
                    if (typeof min !== 'number' || !Number.isFinite(min) || min <= 0 || min > 100) fail(`${label} minimum difficulty must be a number above 0.`);
                    else out.auto.minDifficulty = min;
                }
            }
        } else if (goal.type === 'check') {
            if (typeof goal.done !== 'boolean') fail(`${label} done must be true or false.`);
            out.done = goal.done === true;
        } else {
            out.status = text(goal.status, `${label} status`, 200);
            // Older saves have no checkbox for these, which reads as not done.
            if (goal.done !== undefined && typeof goal.done !== 'boolean') fail(`${label} done must be true or false.`);
            out.done = goal.done === true;
        }
        if (details) out.details = details;
        return out;
    });

    let itemCount = 0;
    const checklists = listsIn.map((list, index) => {
        const label = `Checklist ${index + 1}`;
        if (!isPlainObject(list)) { fail(`${label} is not valid.`); return null; }
        const out = { id: takeId(list.id, label), title: text(list.title, `${label} title`, 80, { required: true }) };
        const itemsIn = list.items === undefined ? [] : list.items;
        if (!Array.isArray(itemsIn)) { fail(`${label} items must be a list.`); return out; }
        itemCount += itemsIn.length;
        if (itemCount > WISHLIST_LIMITS.items) { fail(`Use at most ${WISHLIST_LIMITS.items} checklist items in total.`); return out; }
        out.items = itemsIn.map((item, itemIndex) => {
            const itemLabel = `${label} item ${itemIndex + 1}`;
            if (!isPlainObject(item)) { fail(`${itemLabel} is not valid.`); return null; }
            const entry = { name: text(item.name, `${itemLabel} name`, 100, { required: true }) };
            if (item.levelId !== undefined && item.levelId !== null && item.levelId !== '') {
                if (typeof item.levelId !== 'string' || !/^\d{1,12}$/.test(item.levelId)) fail(`${itemLabel} level ID must be digits only.`);
                else entry.levelId = item.levelId;
            }
            const note = text(item.note, `${itemLabel} note`, 100);
            if (note) entry.note = note;
            if (typeof item.done !== 'boolean') fail(`${itemLabel} done must be true or false.`);
            entry.done = item.done === true;
            return entry;
        });
        return out;
    });

    if (errors.length) return { wishlist: null, errors };
    return { wishlist: { goals, checklists }, errors: null };
}

const emptyWishlist = () => ({ goals: [], checklists: [] });

// POST /wishlist/read {} -> { wishlist, blob }   (blob is null while the file doesn't exist yet)
async function readWishlist(request, env) {
    await requireSession(request, env);
    const state = await readHead(env);
    const found = await readFileAt(env, state, WISHLIST_PATH);
    if (!found) return { ok: true, wishlist: emptyWishlist(), blob: null };
    let parsed;
    try { parsed = JSON.parse(found.text); } catch { throw new HttpError(500, 'data/wishlist.json is not valid JSON, so it cannot be edited here.'); }
    const { wishlist, errors } = validateWishlist(parsed);
    if (errors) throw new HttpError(500, `data/wishlist.json has a problem: ${errors[0]}`);
    return { ok: true, wishlist, blob: found.blob };
}

// POST /wishlist/save { wishlist, blob } -> { ok, commit, url }
async function saveWishlist(request, env) {
    await requireSession(request, env);
    const body = await readJson(request, MAX_WISHLIST_CHARS);
    const { wishlist, errors } = validateWishlist(body.wishlist);
    if (errors) throw new HttpError(400, errors[0], { errors });
    const blob = body.blob === null || body.blob === undefined ? null : body.blob;
    if (blob !== null && !(typeof blob === 'string' && /^[0-9a-f]{40}$/.test(blob))) {
        throw new HttpError(400, 'Reload the to do list and try again.');
    }

    const state = await readHead(env);
    const current = await readFileAt(env, state, WISHLIST_PATH);
    // Somebody (or another tab) saved since this was loaded: don't overwrite their change.
    if ((current ? current.blob : null) !== blob) {
        throw new HttpError(409, 'The to do list changed after you opened it. Reload the page and apply your edit again.');
    }

    const commit = await createCommit(env, state, [{ path: WISHLIST_PATH, content: JSON.stringify(wishlist, null, 4) + '\n' }],
        'Update to do list\n\nSaved from the To Do List page.');
    return { ok: true, commit: commit.sha, url: commit.html_url };
}

/* ---------- Discord announcement (EDL list only) ---------- */

// Role pinged under every post. Change it with the DISCORD_ROLE_ID variable instead of editing this.
const DEFAULT_PING_ROLE_ID = '1439890188078944356';
// Role pinged under tower announcements. Change it with the DISCORD_TOWER_ROLE_ID variable.
const DEFAULT_TOWER_PING_ROLE_ID = '1439890323772936264';
// A tower ranked past this place is on the legacy list. Must match TOWER_EXTENDED_END in script/towers.js.
const TOWER_LEGACY_AFTER = 100;
const DISCORD_MAX_CHARS = 2000;
const TOP_TEN = 10;

// Levels are read from GitHub in a single query per batch, because a worker may only make a
// limited number of outside requests and a list can hold hundreds of levels.
const GRAPHQL_BATCH = 150;
const GRAPHQL_MAX_BATCHES = 10;

// Same weights as the website: gameplay 70%, deco 20%, song 10%.
const SCORE_PARTS = [['gameplay', 7], ['deco', 2], ['song', 1]];

// In the order they appear in the message. Every board is sorted high to low.
const BOARDS = [
    { key: 'difficulty', by: 'difficulty', title: 'Top Ten By Difficulty' },
    { key: 'score', by: 'score', title: 'Top Ten By Score' },
    { key: 'attempts', by: 'attempts', title: 'Top Ten By Attempts' }
];

// The three numbers a level is ranked by. A missing value is null (the level is left off that board).
function levelMetrics(level) {
    const raw = level?.diffRating;
    const text = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
    const difficulty = /^\d+(\.\d+)?$/.test(text) ? Number(text) : null;

    // The weighted total times ten, so equal scores are exactly equal with no rounding drift.
    const score = SCORE_PARTS.every(([key]) => Number.isFinite(level?.[key]))
        ? SCORE_PARTS.reduce((sum, [key, weight]) => sum + level[key] * weight, 0)
        : null;

    const attempts = Number.isFinite(level?.attempts) ? level.attempts : null;
    return { difficulty, score, attempts };
}

// Equal values are ordered A-Z by name, ignoring capitals. The website's sorting uses the same rule
// (NAME_COLLATOR in script/script.js), so a placement here is the place the site shows.
const NAME_COLLATOR = new Intl.Collator('en', { sensitivity: 'base' });

// Where the new level lands on each board, and who it pushes out of a top ten.
function computePlacements(existing, level) {
    const mine = levelMetrics(level);
    const myName = typeof level?.name === 'string' ? level.name : '';
    const others = existing.map(({ file, level: other }) => ({
        file,
        name: typeof other?.name === 'string' && other.name.trim() ? other.name.trim() : file,
        metrics: levelMetrics(other)
    }));

    return BOARDS.flatMap(board => {
        const value = mine[board.key];
        if (value === null) return [];

        const ranked = others
            .filter(other => other.metrics[board.key] !== null)
            .sort((a, b) => b.metrics[board.key] - a.metrics[board.key]
                || NAME_COLLATOR.compare(a.name, b.name)
                || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
        // Everything that beats the new level: a higher value, or the same value and a name that sorts first.
        const rank = 1 + ranked.filter(other => other.metrics[board.key] > value
            || (other.metrics[board.key] === value && NAME_COLLATOR.compare(other.name, myName) <= 0)).length;

        // The level sitting at #10 right now drops to #11. Nobody drops out of a list that
        // doesn't have ten ranked levels yet.
        const pushed = rank <= TOP_TEN ? ranked[TOP_TEN - 1] : undefined;
        return [{ board, rank, pushedOut: pushed ? { file: pushed.file, name: pushed.name } : null }];
    });
}

// Backslash-escapes the characters Discord would otherwise read as formatting, links, emoji or mentions.
function escapeInline(text) {
    return String(text).replace(/[\\*_~`|>#<@:[\]()-]/g, '\\$&');
}

function escapeName(name) {
    return escapeInline(String(name).replace(/\s+/g, ' ').trim());
}

// "a", "a and b", "a, b, and c".
function joinList(items) {
    if (items.length <= 2) {
        // two items that already contain "and" read better with a comma
        return items.join(items.some(item => item.includes(' and ')) ? ', and ' : ' and ');
    }
    return `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;
}

// The italic, quoted comment. Each line is italicised on its own so line breaks can't break it.
function commentBlock(comment) {
    const lines = String(comment).split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(escapeInline);
    if (!lines.length) return '';
    lines[0] = `"${lines[0]}`;
    lines[lines.length - 1] += '"';
    return lines.map(line => `*${line}*`).join('\n');
}

// "This pushes X out of my Top Ten By Difficulty, and Y out of my Top Ten By Score."
// One entry per level that was pushed out; a level pushed out of two lists is named once.
function pushLine(placements) {
    const groups = new Map();
    for (const { board, rank, pushedOut } of placements) {
        if (rank > TOP_TEN || !pushedOut) continue;
        const group = groups.get(pushedOut.file) ?? { name: pushedOut.name, titles: [] };
        group.titles.push(board.title);
        groups.set(pushedOut.file, group);
    }
    if (!groups.size) return null;

    const parts = [...groups.values()].map(({ name, titles }) => `${escapeName(name)} out of my ${titles.length === 2 ? titles.join(' and ') : joinList(titles)}`);
    const text = parts.length === 2 ? parts.join(', and ') : joinList(parts);
    return `*This pushes ${text}.*`;
}

// The whole message:
//   **Level** has been placed, placing at **#1** by difficulty, **#2** by score, and **#3** by attempts.
//   *This pushes Other out of my Top Ten By Difficulty, and Another out of my Top Ten By Score.*
//                                                    <- or, when nothing is pushed out, the comment
//
//   <@&role>
function buildAnnouncement(level, placements, roleId) {
    const spots = placements.map(({ board, rank }) => `**#${rank}** by ${board.by}`);
    const opening = `**${escapeName(level.name)}** has been placed, placing at ${joinList(spots)}.`;
    const pushes = pushLine(placements);
    const ping = `<@&${roleId}>`;

    const assemble = comment => [opening, pushes ?? commentBlock(comment)].filter(Boolean).join('\n') + `\n\n${ping}`;

    // Discord rejects messages over 2000 characters, so a very long comment is shortened.
    let comment = typeof level.comments === 'string' ? level.comments.trim() : '';
    let content = assemble(comment);
    while (content.length > DISCORD_MAX_CHARS && comment.length > 0) {
        comment = comment.slice(0, Math.max(0, Math.floor(comment.length * 0.9) - 1)).trimEnd();
        content = assemble(comment ? `${comment}…` : '');
    }
    return content;
}

function isDiscordWebhook(value) {
    try {
        const url = new URL(value);
        return url.protocol === 'https:'
            && ['discord.com', 'discordapp.com', 'ptb.discord.com', 'canary.discord.com'].includes(url.hostname)
            && /^\/api(\/v\d+)?\/webhooks\/\d+\/[\w-]+\/?$/.test(url.pathname);
    } catch {
        return false;
    }
}

function redact(text, secrets) {
    let out = String(text ?? '');
    for (const secret of secrets) {
        if (secret) out = out.split(String(secret)).join('[hidden]');
    }
    return out;
}

// Reads every existing level file as of one commit, a batch of files per request.
async function fetchExistingLevels(env, repo, sha, entries, dir = 'data') {
    const [owner, name] = repo.split('/');
    const files = [...new Set(entries.map(entry => entry.replace(/\.json$/, '')))]
        .filter(file => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(file));

    const batches = [];
    for (let i = 0; i < files.length; i += GRAPHQL_BATCH) batches.push(files.slice(i, i + GRAPHQL_BATCH));
    if (batches.length > GRAPHQL_MAX_BATCHES) throw new Error('There are too many levels to read at once.');

    const results = await Promise.all(batches.map(async batch => {
        const fields = batch
            .map((file, i) => `l${i}: object(expression: ${JSON.stringify(`${sha}:${dir}/${file}.json`)}) { ... on Blob { text } }`)
            .join('\n');
        const response = await fetch('https://api.github.com/graphql', {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${env.GITHUB_TOKEN}`,
                'Content-Type': 'application/json',
                'User-Agent': 'lxnarmoon-add-level'
            },
            body: JSON.stringify({
                query: `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) {\n${fields}\n} }`,
                variables: { owner, name }
            })
        });
        if (!response.ok) throw new Error(`GitHub returned ${response.status} while reading the levels.`);

        const payload = await response.json();
        const repository = payload?.data?.repository;
        if (!repository) throw new Error(`GitHub sent no level data. ${payload?.errors?.[0]?.message ?? ''}`.trim());

        return batch.flatMap((file, i) => {
            // An index entry with no file yet (a placeholder) comes back empty and is skipped.
            const text = repository[`l${i}`]?.text;
            if (typeof text !== 'string') return [];
            try {
                const level = JSON.parse(text);
                return level && typeof level === 'object' && !Array.isArray(level) ? [{ file, level }] : [];
            } catch {
                return [];
            }
        });
    }));

    return results.flat();
}

function pingRoleId(env, list = 'edl') {
    const [variable, fallback] = list === 'towers'
        ? ['DISCORD_TOWER_ROLE_ID', DEFAULT_TOWER_PING_ROLE_ID]
        : ['DISCORD_ROLE_ID', DEFAULT_PING_ROLE_ID];
    return /^\d{15,25}$/.test(String(env[variable] || '').trim()) ? String(env[variable]).trim() : fallback;
}

/* ---------- Tower announcement ---------- */

// "Steeple of Warp Zone (SoWZ)"
function towerLabel(tower, fallback = '') {
    const name = typeof tower?.name === 'string' && tower.name.trim() ? tower.name.trim() : fallback;
    const acronym = typeof tower?.acronym === 'string' ? tower.acronym.trim() : '';
    return acronym ? `${name} (${acronym})` : name;
}

// Where the new tower lands in the difficulty order (high to low, ties A-Z by name like the site),
// who sits right above and below it, and who it pushes into the legacy list.
function computeTowerPlacement(existing, tower) {
    const mine = levelMetrics(tower).difficulty;
    const myName = typeof tower?.name === 'string' ? tower.name : '';
    const ranked = existing
        .map(({ file, level }) => ({ file, level, name: typeof level?.name === 'string' ? level.name : file, difficulty: levelMetrics(level).difficulty }))
        .filter(other => other.difficulty !== null)
        .sort((a, b) => b.difficulty - a.difficulty
            || NAME_COLLATOR.compare(a.name, b.name)
            || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));

    const rank = 1 + ranked.filter(other => other.difficulty > mine
        || (other.difficulty === mine && NAME_COLLATOR.compare(other.name, myName) <= 0)).length;

    const higher = ranked[rank - 2];   // the tower that ends up directly above (one rank better)
    const lower = ranked[rank - 1];    // the tower that ends up directly below
    const pushed = rank <= TOWER_LEGACY_AFTER ? ranked[TOWER_LEGACY_AFTER - 1] : undefined;
    return {
        rank,
        legacy: rank > TOWER_LEGACY_AFTER,
        higher: higher ? towerLabel(higher.level, higher.file) : null,
        lower: lower ? towerLabel(lower.level, lower.file) : null,
        pushedOut: pushed ? towerLabel(pushed.level, pushed.file) : null
    };
}

// **Name (ACR)** has been placed at **#73** with a personal difficulty of 7.69, above X, and below Y. This pushes Z to the Legacy List.
function buildTowerAnnouncement(tower, placement, roleId) {
    const where = placement.legacy ? 'in the Legacy List' : `at **#${placement.rank}**`;
    // "above X" is the tower now ranked right below this one; "below Y" is the one ranked right above it.
    const around = [
        placement.lower ? `above ${escapeName(placement.lower)}` : null,
        placement.higher ? `below ${escapeName(placement.higher)}` : null
    ].filter(Boolean);
    const neighbours = around.length === 2 ? `, ${around[0]}, and ${around[1]}` : around.length ? `, ${around[0]}` : '';

    const opening = `**${escapeName(towerLabel(tower))}** has been placed ${where} with a personal difficulty of ${escapeInline(tower.diffRating)}${neighbours}.`;
    const pushes = placement.pushedOut ? ` This pushes ${escapeName(placement.pushedOut)} to the Legacy List.` : '';
    return `${opening}${pushes}\n\n<@&${roleId}>`;
}

async function composeAnnouncement(env, list, { repo, headSha, entries, level, dir }) {
    const config = listConfig(list);
    const existing = await fetchExistingLevels(env, repo, headSha, entries, dir ?? config.dir);
    return list === 'towers'
        ? buildTowerAnnouncement(level, computeTowerPlacement(existing, level), pingRoleId(env, list))
        : buildAnnouncement(level, computePlacements(existing, level), pingRoleId(env, list));
}

// Never throws: the entry is already saved, so a Discord problem only changes the `discord` status.
async function announceEntry(env, list, state) {
    const webhook = String(env.DISCORD_WEBHOOK_URL || '').trim();
    if (!webhook) return { discord: 'skipped' };

    let content = null;
    try {
        content = await composeAnnouncement(env, list, state);

        if (!isDiscordWebhook(webhook)) throw new Error('DISCORD_WEBHOOK_URL is not a Discord webhook address.');
        const response = await fetch(webhook, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            // Only the one role may be pinged, so nothing in a name or comment can ping anyone else.
            body: JSON.stringify({ content, allowed_mentions: { parse: [], roles: [pingRoleId(env, list)] } })
        });
        if (!response.ok) throw new Error(`Discord returned ${response.status}.`);
        return { discord: 'sent' };
    } catch (error) {
        console.error('Discord post failed:', redact(error?.message, [webhook, env.GITHUB_TOKEN]));
        return content ? { discord: 'failed', announcement: content } : { discord: 'failed' };
    }
}

/* ---------- POST /preview ---------- */

// Shows the message that adding this entry would post, without saving or posting anything.
async function previewAnnouncement(request, env) {
    await requireSession(request, env);
    const body = await readJson(request);

    if (body.list !== 'edl' && body.list !== 'towers') throw new HttpError(400, 'Announcements are only posted for the EDL and towers lists.');
    const config = listConfig(body.list);
    const { level, errors } = validateEntry(config, body.level, body.file);
    if (errors) throw new HttpError(400, 'Some fields need fixing.', { fields: errors });

    const state = await readHead(env);
    const entries = await readIndex(env, state, body.list);

    let announcement;
    try {
        announcement = await composeAnnouncement(env, body.list, { repo: state.repo, headSha: state.headSha, entries, level, dir: config.dir });
    } catch (error) {
        console.error('Preview failed:', redact(error?.message, [env.GITHUB_TOKEN]));
        throw new HttpError(502, 'Could not read the existing entries to work out the placements.');
    }
    return { ok: true, announcement, webhook: Boolean(String(env.DISCORD_WEBHOOK_URL || '').trim()) };
}

/* ---------- GET /sclp?name=... ---------- */

// The SCLP sheet (https://sclp.pro) lists every tower with its difficulty times 100 (869 = 8.69).
// This is the same lookup as the XLOOKUP in the spreadsheet: match the name in column B, read column C / 100.
// The sheet has to be shared as "anyone with the link can view". Override with SCLP_SHEET_ID / SCLP_SHEET_GID.
const SCLP_DEFAULT_SHEET_ID = '1atyb-c8rnIjzK1BwRbpG2yh1L8y94cpklAXNrVmC-iM';
const SCLP_DEFAULT_GID = '0';
const SCLP_CACHE_S = 3600;
const SCLP_MEMORY_MS = 10 * 60_000;
let sclpMemory = null;

// Minimal CSV reader (quoted cells, doubled quotes, line breaks inside quotes).
function parseCsv(textValue) {
    const rows = [];
    let row = [];
    let cell = '';
    let quoted = false;
    for (let i = 0; i < textValue.length; i++) {
        const char = textValue[i];
        if (quoted) {
            if (char === '"' && textValue[i + 1] === '"') { cell += '"'; i++; }
            else if (char === '"') quoted = false;
            else cell += char;
        } else if (char === '"') {
            quoted = true;
        } else if (char === ',') {
            row.push(cell); cell = '';
        } else if (char === '\n' || char === '\r') {
            if (char === '\r' && textValue[i + 1] === '\n') i++;
            row.push(cell); cell = '';
            rows.push(row); row = [];
        } else {
            cell += char;
        }
    }
    if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
    return rows;
}

// Names are compared without capitals or doubled spaces. The sheet's names are used as written
// ("Tower of X: Super Nerf (2023)" stays whole), while the name being looked up is tried in full
// first and then without a trailing "(ACRONYM)", like TRIM(LEFT(A, FIND("("))) in the spreadsheet.
function sclpNormalize(name) {
    return String(name ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function sclpKeys(name) {
    const full = sclpNormalize(name);
    const trimmed = sclpNormalize(String(name ?? '').split('(')[0]);
    return trimmed && trimmed !== full ? [full, trimmed] : [full];
}

function buildSclpMap(csvText) {
    const map = new Map();
    for (const row of parseCsv(csvText)) {
        const key = sclpNormalize(row[1]);
        const value = /^\d+(\.\d+)?$/.test(String(row[2] ?? '').trim()) ? Number(String(row[2]).trim()) : NaN;
        // The first match wins, as XLOOKUP does.
        if (key && Number.isFinite(value) && !map.has(key)) map.set(key, value / 100);
    }
    return map;
}

async function loadSclpMap(env) {
    if (sclpMemory && Date.now() - sclpMemory.at < SCLP_MEMORY_MS) return sclpMemory.map;

    const id = /^[\w-]{20,80}$/.test(String(env.SCLP_SHEET_ID || '')) ? env.SCLP_SHEET_ID : SCLP_DEFAULT_SHEET_ID;
    const gid = /^\d{1,12}$/.test(String(env.SCLP_SHEET_GID || '')) ? env.SCLP_SHEET_GID : SCLP_DEFAULT_GID;
    // Two Google addresses serve the same sheet as CSV. The second is a fallback for when the first is refused.
    const urls = [
        `https://docs.google.com/spreadsheets/d/${id}/export?format=csv&gid=${gid}`,
        `https://docs.google.com/spreadsheets/d/${id}/gviz/tq?tqx=out:csv&gid=${gid}`
    ];

    const cache = typeof caches !== 'undefined' ? caches.default : null;
    let csvText = null;
    const problems = [];
    for (const url of urls) {
        if (cache) {
            const hit = await cache.match(url);
            if (hit) { csvText = await hit.text(); break; }
        }
        try {
            const response = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (compatible; lxnarmoon-website)' } });
            const type = response.headers.get('content-type') || '';
            if (!response.ok || !/csv|text\/plain/i.test(type)) {
                problems.push(`Google answered ${response.status}${/html/i.test(type) ? ' with a web page (is the sheet shared as "anyone with the link can view"?)' : ''}`);
                continue;
            }
            csvText = await response.text();
            if (cache) {
                await cache.put(url, new Response(csvText, { headers: { 'Cache-Control': `public, max-age=${SCLP_CACHE_S}`, 'Content-Type': 'text/csv' } }));
            }
            break;
        } catch (error) {
            problems.push(`could not reach Google (${String(error?.message || error).slice(0, 60)})`);
        }
    }
    if (csvText === null) {
        const error = new Error(problems.join('; '));
        error.sclpReason = problems[0];
        throw error;
    }

    const map = buildSclpMap(csvText);
    if (!map.size) throw new Error('The SCLP sheet had no towers in it.');
    sclpMemory = { at: Date.now(), map };
    return map;
}

async function sclpLookup(request, env) {
    const name = new URL(request.url).searchParams.get('name') ?? '';
    if (!name.trim() || name.length > 200) throw new HttpError(400, 'Give a tower name.');

    let map;
    try {
        map = await loadSclpMap(env);
    } catch (error) {
        console.error('SCLP lookup failed:', redact(error?.message, [env.GITHUB_TOKEN]));
        throw new HttpError(502, `The SCLP sheet could not be read right now${error?.sclpReason ? ` (${error.sclpReason})` : ''}.`);
    }
    const rating = sclpKeys(name).map(key => map.get(key)).find(value => value !== undefined);
    return rating === undefined ? { ok: true, found: false } : { ok: true, found: true, rating: rating.toFixed(2) };
}
