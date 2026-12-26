const express = require('express');
const cors = require('cors');
const { JSDOM } = require('jsdom');
const fs = require('fs');
const path = require('path');
const crypto = require('node:crypto');

const app = express();
const PORT = Number(process.env.PORT || 8000);

app.set('trust proxy', 1);

// Konfigurasi Target Domain Embed (bisa di-override via env)
const TARGET_HOST = process.env.TARGET_HOST || 'https://dunexali.ink';
const FIXED_TOKEN = process.env.FIXED_TOKEN || 'b8e7277e57d09b21cc66ab3e2977';
const USER_AGENT = process.env.USER_AGENT || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const UPSTREAM_TIMEOUT_MS = Number(process.env.UPSTREAM_TIMEOUT_MS || 12000);

// Konfigurasi Rakuten Channel Proxy & Catchup
const RAKUTEN_REFERER = 'https://channel.rakuten.co.jp/';
const EZDRM_PROXY_PREFIX = process.env.EZDRM_PROXY_PREFIX || 'https://widevine-dash.ezdrm.com/proxy?pX=97B7F0&token=';
const RAKUTEN_PROGRAMS_API = 'https://backendapi.channel.rakuten.co.jp/platform/content/programs';
const RAKUTEN_VOD_DETAIL_API = 'https://backendapi.channel.rakuten.co.jp/platform/content/vod';
const RAKUTEN_VOD_CACHE_TTL_MS = Number(process.env.RAKUTEN_VOD_CACHE_TTL_MS || 10 * 60 * 1000);

// Konfigurasi Abema Replay & ClearKey Proxy
const ABEMA_SCHEDULE_URL = process.env.ABEMA_SCHEDULE_URL || 'https://raw.githubusercontent.com/herycp/epg-Abema/refs/heads/main/dist/epg/catchup_slots.json';
const ABEMA_PLAYLIST_URL = process.env.ABEMA_PLAYLIST_URL || 'https://raw.githubusercontent.com/herycp/Playlist-abema/refs/heads/main/playlist.m3u';
const ABEMA_REPLAY_RAW_BASE = process.env.ABEMA_REPLAY_RAW_BASE || 'https://raw.githubusercontent.com/herycp/replay-abema/refs/heads/main';
const ABEMA_JWK_CHANNELS_BASE = process.env.ABEMA_JWK_CHANNELS_BASE || 'https://raw.githubusercontent.com/herycp/Db-keyAbm/refs/heads/main/dist/clearkey/channels';
const ABEMA_JWK_TTL_MS = Number(process.env.ABEMA_JWK_TTL_MS || 5 * 60 * 1000);
const ABEMA_IO_API = 'https://api.abema.io';
const ABEMA_VOD_CDN_BASE = 'https://vod-abematv.akamaized.net';

const ABEMA_CACHE_TTL_MS = 5 * 60 * 1000;
const ABEMA_LICENSE_CHASE_TTL_MS = 45 * 1000;
const ABEMA_LICENSE_REPLAY_TTL_MS = 10 * 60 * 1000;
const MAX_REPLAY_CHANNELS_CACHE = 200;
const MAX_LICENSE_CACHE = 1000;
const ZERO_UUID_B64URL = 'AAAAAAAAAAAAAAAAAAAAAA';

const METADATA_KEYS = new Set([
    'channel_id', 'channel', 'tvg_id', 'tvg-id', 'name', 'title',
    'updated_at', 'updated_at_utc', 'created_at', 'type', 'schema', 'version'
]);

class BoundedMap {
    constructor(maxSize = 500) {
        this.maxSize = maxSize;
        this.map = new Map();
    }
    get(key) {
        const val = this.map.get(key);
        if (val !== undefined) {
            this.map.delete(key);
            this.map.set(key, val);
        }
        return val;
    }
    set(key, val) {
        if (this.map.has(key)) {
            this.map.delete(key);
        } else if (this.map.size >= this.maxSize) {
            const oldestKey = this.map.keys().next().value;
            this.map.delete(oldestKey);
        }
        this.map.set(key, val);
    }
}

const abemaCache = {
    schedule: { ts: 0, data: null },
    playlistKeys: { ts: 0, byKidB64: new Map(), bySlot: new Map() },
    replayChannels: new BoundedMap(MAX_REPLAY_CHANNELS_CACHE),
    jwkChannels: new BoundedMap(MAX_REPLAY_CHANNELS_CACHE),
};

const abemaJwkInflight = new Map();
const abemaLicenseCache = new BoundedMap(MAX_LICENSE_CACHE);
const rakutenVodCache = new BoundedMap(1000);

app.use(cors());
app.options('*', cors());
app.use(express.json({ type: ['application/json', 'application/*+json'], limit: '1mb' }));
app.use(express.text({ type: ['text/plain'], limit: '1mb' }));
app.use(express.raw({ type: ['application/octet-stream'], limit: '1mb' }));

async function fetchWithTimeout(url, options = {}, timeoutMs = UPSTREAM_TIMEOUT_MS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await globalThis.fetch(url, { ...options, signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

function convertM3u8ToAbsolute(m3u8Text, baseUrlStr) {
    const baseUrl = new URL(baseUrlStr);
    return m3u8Text.split('\n').map(line => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) return line;
        try {
            return new URL(trimmed, baseUrl.href).href;
        } catch (_) {
            return line;
        }
    }).join('\n');
}

function isValidHttpUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return false;
    try {
        const parsed = new URL(rawUrl);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch (_) {
        return false;
    }
}

function parseUtcInputToSec(raw) {
    if (raw === undefined || raw === null) return NaN;
    let s = String(raw).trim();
    if (!s || s.includes('{') || s.includes('}')) return NaN;

    // 1. Unix epoch (detik atau milidetik)
    if (/^\d+$/.test(s)) {
        const n = Number(s);
        return n > 1e12 ? Math.floor(n / 1000) : n;
    }

    // 2. Format compact IPTV: YYYYMMDDTHHMMSSZ atau YYYYMMDDTHHMMSS
    const compact = s.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/i);
    if (compact) {
        const [, Y, M, D, h, m, sec] = compact;
        s = `${Y}-${M}-${D}T${h}:${m}:${sec}Z`;
    } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(s)) {
        // Jika ISO tanpa offset/Z, anggap UTC
        s = `${s}Z`;
    }

    const ms = Date.parse(s);
    return Number.isNaN(ms) ? NaN : Math.floor(ms / 1000);
}

function parseStartUtc(raw) {
    return parseUtcInputToSec(raw);
}

function resolveStartWithFallback(rawStart, allowLiveFallback = true) {
    const parsed = parseUtcInputToSec(rawStart);
    if (!Number.isNaN(parsed) && parsed > 0) {
        return { startSec: parsed, fallbackUsed: false };
    }
    if (allowLiveFallback) {
        return { startSec: Math.floor(Date.now() / 1000), fallbackUsed: true };
    }
    return { startSec: NaN, fallbackUsed: false };
}

function formatRakutenDateJst(unixSec) {
    const jstMs = (unixSec + 9 * 3600) * 1000;
    return new Date(jstMs).toISOString().slice(0, 10);
}

function extractRakutenVodUrl(item) {
    if (!item || typeof item !== 'object') return '';
    for (const key of ['vodUrl', 'manifestUrl', 'streamUrl', 'hlsUrl', 'playUrl', 'url']) {
        const val = typeof item[key] === 'string' ? item[key].trim() : '';
        if (isValidHttpUrl(val)) return val;
    }
    return '';
}

async function fetchRakutenPrograms(channelId, dateStr) {
    const url = `${RAKUTEN_PROGRAMS_API}?platform=WEB&date=${encodeURIComponent(dateStr)}&channelId=${encodeURIComponent(channelId)}`;
    const res = await fetchWithTimeout(url, {
        headers: {
            'User-Agent': USER_AGENT,
            'Referer': RAKUTEN_REFERER,
            'Origin': 'https://channel.rakuten.co.jp',
            'Accept': 'application/json, text/plain, */*',
        },
    });
    if (!res.ok) {
        throw new Error(`Gagal ambil jadwal Rakuten (HTTP ${res.status})`);
    }
    const json = await res.json();
    const list = Array.isArray(json?.data) ? json.data : [];
    const ch = list.find(item => String(item?.id) === String(channelId)) || list[0];
    return Array.isArray(ch?.programs) ? ch.programs : [];
}

function matchRakutenProgramByTime(programs, targetSec) {
    if (!Array.isArray(programs) || programs.length === 0) return null;

    for (const prog of programs) {
        const startSec = parseUtcInputToSec(prog?.start);
        const endSec = parseUtcInputToSec(prog?.end);
        if (!Number.isNaN(startSec) && !Number.isNaN(endSec) && targetSec >= startSec && targetSec < endSec) {
            return { program: prog, matchType: 'strict_range' };
        }
    }

    let best = null;
    let bestDiff = Infinity;
    for (const prog of programs) {
        const startSec = parseUtcInputToSec(prog?.start);
        if (Number.isNaN(startSec)) continue;
        const diff = Math.abs(startSec - targetSec);
        if (diff < bestDiff) {
            bestDiff = diff;
            best = prog;
        }
    }
    if (best && bestDiff <= 300) {
        return { program: best, matchType: 'nearest_start' };
    }
    return null;
}

async function resolveRakutenVodFromEpisodeId(episodeId, channelId = '') {
    const targetId = String(episodeId || '').trim();
    if (!targetId) return null;

    const now = Date.now();
    const cached = rakutenVodCache.get(targetId);
    if (cached && (now - cached.ts) < RAKUTEN_VOD_CACHE_TTL_MS) {
        return cached.data;
    }

    const url = `${RAKUTEN_VOD_DETAIL_API}/${encodeURIComponent(targetId)}?platform=WEB`;
    const res = await fetchWithTimeout(url, {
        headers: {
            'User-Agent': USER_AGENT,
            'Referer': RAKUTEN_REFERER,
            'Origin': 'https://channel.rakuten.co.jp',
            'Accept': 'application/json, text/plain, */*',
        },
    });
    if (!res.ok) {
        throw new Error(`Gagal ambil VOD Rakuten episodeId=${targetId} (HTTP ${res.status})`);
    }

    const payload = await res.json();
    const data = payload?.data;
    const container = (data && typeof data === 'object' && !Array.isArray(data)) ? data : {};

    let selected = null;
    if (Array.isArray(container.vods) && container.vods.length > 0) {
        selected = container.vods.find(item =>
            item && (String(item.episodeId ?? '') === targetId || String(item.id ?? '') === targetId)
        ) || container.vods[0];
    } else if (Array.isArray(data) && data.length > 0) {
        selected = data[0];
    } else if (extractRakutenVodUrl(container)) {
        selected = container;
    }

    const vodUrl = extractRakutenVodUrl(selected) || extractRakutenVodUrl(container);
    if (!vodUrl) return null;

    const drm = {
        ...(container.drm && typeof container.drm === 'object' ? container.drm : {}),
        ...(selected?.drm && typeof selected.drm === 'object' ? selected.drm : {}),
    };

    const result = {
        episodeId: targetId,
        channelId: String(selected?.channelId ?? channelId ?? ''),
        vodUrl,
        widevineToken: String(drm.widevineToken || '').trim(),
    };

    rakutenVodCache.set(targetId, { ts: now, data: result });
    return result;
}

function toStrictB64Url16(val) {
    if (!val || typeof val !== 'string') return '';
    const s = val.trim();
    if (!s) return '';

    const hexCandidate = s.replace(/-/g, '').toLowerCase();
    if (/^[0-9a-f]{32}$/.test(hexCandidate)) {
        return Buffer.from(hexCandidate, 'hex').toString('base64url');
    }

    if (!/^[A-Za-z0-9+/_-]+=*$/.test(s)) return '';
    const normalized = s.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
    try {
        const buf = Buffer.from(padded, 'base64');
        if (buf.length !== 16) return '';
        const b64url = buf.toString('base64url');
        return /^[A-Za-z0-9_-]{22}$/.test(b64url) ? b64url : '';
    } catch (_) {
        return '';
    }
}

function toB64Url16(val) {
    return toStrictB64Url16(val);
}

function isSafeChannelSlug(channel) {
    return typeof channel === 'string' && /^[A-Za-z0-9._-]{1,100}$/.test(channel.trim());
}

function consumeKeyMap(mapObj, pushEntry) {
    if (!mapObj || typeof mapObj !== 'object' || Array.isArray(mapObj)) return;
    for (const [kidRaw, kRaw] of Object.entries(mapObj)) {
        if (METADATA_KEYS.has(String(kidRaw).toLowerCase())) continue;
        if (typeof kRaw === 'string') {
            pushEntry(kidRaw, kRaw);
        } else if (kRaw && typeof kRaw === 'object') {
            pushEntry(
                kRaw.kid ?? kRaw.kidHex ?? kRaw.keyId ?? kidRaw,
                kRaw.k ?? kRaw.key ?? kRaw.clearKey ?? kRaw.key_hex
            );
        }
    }
}

function normalizeChannelJsonToJwk(rawJson) {
    const out = [];
    const seen = new Set();

    const pushEntry = (kidRaw, kRaw) => {
        const kid = toStrictB64Url16(kidRaw);
        const k = toStrictB64Url16(kRaw);
        if (!kid || !k || kid === ZERO_UUID_B64URL) return;
        if (seen.has(kid)) return;
        seen.add(kid);
        out.push({ kty: 'oct', kid, k });
    };

    const consumeArray = (arr) => {
        if (!Array.isArray(arr)) return;
        for (const item of arr) {
            if (!item || typeof item !== 'object') continue;
            pushEntry(
                item.kid ?? item.kidHex ?? item.keyId ?? item.kid_hex,
                item.k ?? item.key ?? item.clearKey ?? item.key_hex
            );
        }
    };

    if (Array.isArray(rawJson)) {
        consumeArray(rawJson);
        return out;
    }

    if (rawJson && typeof rawJson === 'object') {
        consumeKeyMap(rawJson.kid_index, pushEntry);
        consumeArray(rawJson.keys);
        consumeArray(rawJson.clearkeys);
        consumeArray(rawJson.entries);

        for (const sectionKey of ['slots', 'programs', 'live']) {
            const section = rawJson[sectionKey];
            if (!section || typeof section !== 'object') continue;
            if (Array.isArray(section)) {
                consumeArray(section);
                continue;
            }
            for (const val of Object.values(section)) {
                if (!val || typeof val !== 'object') continue;
                consumeArray(val.keys);
                consumeArray(val.clearkeys);
                consumeKeyMap(val.kid_index, pushEntry);
            }
        }

        if (out.length === 0) {
            consumeKeyMap(rawJson, pushEntry);
        }
    }

    return out;
}

async function getChannelJwkKeysCached(channel, forceRefresh = false) {
    const ch = String(channel || '').trim();
    if (!isSafeChannelSlug(ch)) return [];

    const now = Date.now();
    const cached = abemaCache.jwkChannels.get(ch);
    if (!forceRefresh && cached && (now - cached.ts) < ABEMA_JWK_TTL_MS) {
        return cached.keys;
    }

    if (abemaJwkInflight.has(ch)) {
        return abemaJwkInflight.get(ch);
    }

    const promise = (async () => {
        const base = ABEMA_JWK_CHANNELS_BASE.replace(/\/+$/, '');
        const url = `${base}/${encodeURIComponent(ch)}.json`;
        try {
            const res = await fetchWithTimeout(url, {
                headers: { 'User-Agent': USER_AGENT }
            });
            if (!res.ok) {
                return cached?.keys || [];
            }
            const json = await res.json();
            const keys = normalizeChannelJsonToJwk(json);
            abemaCache.jwkChannels.set(ch, { ts: Date.now(), keys });
            return keys;
        } catch (err) {
            console.warn(`[ABEMA-JWK] Gagal fetch ${ch}.json:`, err.message);
            return cached?.keys || [];
        } finally {
            abemaJwkInflight.delete(ch);
        }
    })();

    abemaJwkInflight.set(ch, promise);
    return promise;
}

function extractRequestedKidsFromReq(req) {
    const kids = [];
    const singleKidQuery = typeof req.query.kid === 'string' ? req.query.kid.trim() : '';
    if (singleKidQuery) {
        const norm = toStrictB64Url16(singleKidQuery);
        if (norm) kids.push(norm);
    }

    if (req.body) {
        let bodyJson = null;
        if (Buffer.isBuffer(req.body)) {
            const utf8 = req.body.toString('utf8').trim();
            if (utf8.startsWith('{')) {
                try { bodyJson = JSON.parse(utf8); } catch (_) {}
            } else if (req.body.length > 0 && req.body.length % 16 === 0) {
                for (let i = 0; i < req.body.length; i += 16) {
                    kids.push(req.body.subarray(i, i + 16).toString('base64url'));
                }
            }
        } else if (typeof req.body === 'string') {
            const trimmed = req.body.trim();
            if (trimmed.startsWith('{')) {
                try { bodyJson = JSON.parse(trimmed); } catch (_) {}
            }
        } else if (typeof req.body === 'object') {
            bodyJson = req.body;
        }

        if (bodyJson && Array.isArray(bodyJson.kids)) {
            for (const k of bodyJson.kids) {
                const norm = toStrictB64Url16(k);
                if (norm) kids.push(norm);
            }
        }
    }

    return [...new Set(kids)];
}

async function getAbemaScheduleCached() {
    const now = Date.now();
    if (abemaCache.schedule.data && (now - abemaCache.schedule.ts) < ABEMA_CACHE_TTL_MS) {
        return abemaCache.schedule.data;
    }
    const res = await fetchWithTimeout(ABEMA_SCHEDULE_URL, { headers: { 'User-Agent': USER_AGENT } });
    if (!res.ok) throw new Error(`Gagal ambil jadwal Abema (HTTP ${res.status})`);
    const json = await res.json();
    abemaCache.schedule = { ts: now, data: json };
    return json;
}

function parseClearKeyPairsFromM3u(m3uText) {
    const byKidB64 = new Map();
    const bySlot = new Map();
    const lines = String(m3uText || '').split(/\r?\n/);
    let currentSlot = '';

    for (const line of lines) {
        const slotMatch = line.match(/slot[_-]?id[=:"'\s]+([A-Za-z0-9_-]+)/i);
        if (slotMatch) currentSlot = slotMatch[1];

        const kvMatches = [...line.matchAll(/([0-9a-fA-F-]{32,36}|[A-Za-z0-9_-]{20,26}=*):([0-9a-fA-F]{32}|[A-Za-z0-9_-]{20,26}=*)/g)];
        for (const m of kvMatches) {
            const kidB64 = toStrictB64Url16(m[1]);
            const kB64 = toStrictB64Url16(m[2]);
            if (kidB64 && kB64 && kidB64 !== ZERO_UUID_B64URL) {
                const entry = { kidB64, kB64 };
                byKidB64.set(kidB64, entry);
                if (currentSlot) {
                    const arr = bySlot.get(currentSlot) || [];
                    if (!arr.some(x => x.kidB64 === kidB64)) arr.push(entry);
                    bySlot.set(currentSlot, arr);
                }
            }
        }
    }
    return { byKidB64, bySlot };
}

async function getPlaylistKeysCached() {
    const now = Date.now();
    if ((now - abemaCache.playlistKeys.ts) < ABEMA_CACHE_TTL_MS && abemaCache.playlistKeys.byKidB64.size > 0) {
        return abemaCache.playlistKeys;
    }
    const res = await fetchWithTimeout(ABEMA_PLAYLIST_URL, { headers: { 'User-Agent': USER_AGENT } });
    if (!res.ok) throw new Error(`Gagal ambil playlist.m3u (HTTP ${res.status})`);
    const text = await res.text();
    const parsed = parseClearKeyPairsFromM3u(text);
    abemaCache.playlistKeys = { ts: now, ...parsed };
    return abemaCache.playlistKeys;
}

async function getReplayChannelBundleCached(channel) {
    const now = Date.now();
    const cached = abemaCache.replayChannels.get(channel);
    if (cached && (now - cached.ts) < ABEMA_CACHE_TTL_MS) {
        return cached.data;
    }
    const url = `${ABEMA_REPLAY_RAW_BASE}/bundles/${encodeURIComponent(channel)}.json`;
    try {
        const res = await fetchWithTimeout(url, { headers: { 'User-Agent': USER_AGENT } });
        if (!res.ok) return null;
        const data = await res.json();
        abemaCache.replayChannels.set(channel, { ts: now, data });
        return data;
    } catch (_) {
        return null;
    }
}

function matchSlotFromSchedule(scheduleDoc, channel, startSec) {
    const channelsObj = scheduleDoc?.channels || {};
    const rows = channelsObj[channel];
    if (!Array.isArray(rows) || rows.length === 0) return null;

    for (const row of rows) {
        if (!Array.isArray(row) || row.length < 3) continue;
        const s = Number(row[0] || 0);
        const e = Number(row[1] || 0);
        const slotId = String(row[2] || '').trim();
        const programId = row[3] ? String(row[3]) : '';
        if (slotId && s > 0 && Math.abs(s - startSec) <= 5) {
            return { start_at: s, end_at: e, slot_id: slotId, program_id: programId, match_type: 'exact_start' };
        }
    }

    for (const row of rows) {
        if (!Array.isArray(row) || row.length < 3) continue;
        const s = Number(row[0] || 0);
        const e = Number(row[1] || 0);
        const slotId = String(row[2] || '').trim();
        const programId = row[3] ? String(row[3]) : '';
        if (slotId && startSec >= s && (e === 0 || startSec < e)) {
            return { start_at: s, end_at: e, slot_id: slotId, program_id: programId, match_type: 'strict_range' };
        }
    }

    let best = null;
    let bestDiff = Infinity;
    for (const row of rows) {
        if (!Array.isArray(row) || row.length < 3) continue;
        const s = Number(row[0] || 0);
        const e = Number(row[1] || 0);
        const slotId = String(row[2] || '').trim();
        const programId = row[3] ? String(row[3]) : '';
        if (!slotId || s <= 0) continue;
        const diff = Math.abs(s - startSec);
        if (diff < bestDiff) {
            bestDiff = diff;
            best = { start_at: s, end_at: e, slot_id: slotId, program_id: programId, match_type: 'nearest_start' };
        }
    }
    return best;
}

async function extractKidsFromMpdUrl(mpdUrl) {
    if (!isValidHttpUrl(mpdUrl)) return [];
    try {
        const res = await fetchWithTimeout(mpdUrl, {
            headers: {
                'User-Agent': USER_AGENT,
                'Origin': 'https://abema.tv',
                'Referer': 'https://abema.tv/',
            }
        });
        if (!res.ok) return [];
        const xml = await res.text();
        const kids = new Set();
        for (const m of xml.matchAll(/default_KID=["']([^"']+)["']/gi)) {
            for (const tok of m[1].split(/\s+/)) {
                const b64 = toStrictB64Url16(tok);
                if (b64 && b64 !== ZERO_UUID_B64URL) {
                    kids.add(b64);
                }
            }
        }
        return [...kids];
    } catch (_) {
        return [];
    }
}

function extractKeyEntriesFromSlotRecord(slotRec) {
    if (!slotRec || typeof slotRec !== 'object') return [];
    const rawList = Array.isArray(slotRec.keys)
        ? slotRec.keys
        : Array.isArray(slotRec.clearkeys)
            ? slotRec.clearkeys
            : [];
    const out = [];
    for (const item of rawList) {
        if (!item || typeof item !== 'object') continue;
        const kidB64 = toStrictB64Url16(item.kid ?? item.kidHex ?? item.keyId);
        const kB64 = toStrictB64Url16(item.k ?? item.key ?? item.clearKey);
        if (kidB64 && kB64 && kidB64 !== ZERO_UUID_B64URL) {
            out.push({ kidB64, kB64 });
        }
    }
    return out;
}

function appendBundleKeys(pairs, bundle, matched, kidsB64) {
    const slotsObj = bundle?.slots && typeof bundle.slots === 'object' ? bundle.slots : {};
    const candidates = [];

    if (matched?.slot_id && slotsObj[matched.slot_id]) {
        candidates.push(slotsObj[matched.slot_id]);
    }
    if (candidates.length === 0 && matched?.slot_id) {
        const targetLower = String(matched.slot_id).toLowerCase();
        for (const [k, v] of Object.entries(slotsObj)) {
            if (String(k).toLowerCase() === targetLower) {
                candidates.push(v);
                break;
            }
        }
    }
    if (candidates.length === 0 && matched?.program_id) {
        for (const v of Object.values(slotsObj)) {
            if (v && String(v.program_id || v.programId || '') === String(matched.program_id)) {
                candidates.push(v);
            }
        }
    }

    for (const slotRec of candidates) {
        const entries = extractKeyEntriesFromSlotRecord(slotRec);
        for (const entry of entries) {
            if (kidsB64.length === 0 || kidsB64.includes(entry.kidB64)) {
                if (!pairs.some(p => p.kidB64 === entry.kidB64)) {
                    pairs.push(entry);
                }
            }
        }
    }
}

async function resolveAbemaReplayPayload(channel, startSec) {
    const scheduleDoc = await getAbemaScheduleCached();
    const matched = matchSlotFromSchedule(scheduleDoc, channel, startSec);
    if (!matched) return null;

    const nowSec = Math.floor(Date.now() / 1000);
    const isEnded = matched.end_at > 0 && nowSec >= matched.end_at;
    const mode = isEnded ? 'replay_archive' : 'chase_live';
    const mpdType = isEnded ? 'slot' : 'chase';
    const slotApiUrl = `${ABEMA_IO_API}/v1/media/slots/${encodeURIComponent(matched.slot_id)}`;

    const fallbackSlot = `${ABEMA_VOD_CDN_BASE}/slot/${encodeURIComponent(matched.slot_id)}/manifest.mpd`;
    const fallbackChase = `${ABEMA_VOD_CDN_BASE}/chase/slot/${encodeURIComponent(matched.slot_id)}/manifest.mpd`;

    let dashSlot = '';
    let dashChase = '';

    try {
        const slotRes = await fetchWithTimeout(slotApiUrl, {
            headers: {
                'User-Agent': USER_AGENT,
                'Origin': 'https://abema.tv',
                'Referer': 'https://abema.tv/',
            }
        });
        if (slotRes.ok) {
            const slotJson = await slotRes.json();
            const slotObj = slotJson?.slot || {};
            dashSlot = String(slotObj?.playback?.dash || '').trim();
            dashChase = String(slotObj?.chasePlayback?.dash || '').trim();
        }
    } catch (_) {}

    const mpdUrl = isEnded
        ? (dashSlot || fallbackSlot || dashChase || fallbackChase)
        : (dashChase || fallbackChase || dashSlot || fallbackSlot);

    const kidsB64 = mpdUrl ? await extractKidsFromMpdUrl(mpdUrl) : [];
    const pairs = [];
    let keySource = 'none';

    if (!isEnded) {
        try {
            const pl = await getPlaylistKeysCached();
            for (const kid of kidsB64) {
                const found = pl.byKidB64.get(kid);
                if (found && !pairs.some(p => p.kidB64 === found.kidB64)) {
                    pairs.push(found);
                }
            }
            if (pairs.length > 0) keySource = 'playlist-kid';
            if (pairs.length === 0 && pl.bySlot.has(matched.slot_id)) {
                for (const entry of pl.bySlot.get(matched.slot_id)) {
                    if (!pairs.some(p => p.kidB64 === entry.kidB64)) {
                        pairs.push(entry);
                    }
                }
                if (pairs.length > 0) keySource = 'playlist-slot';
            }
        } catch (err) {
            console.warn('[ABEMA-CHASE] Gagal ambil playlist keys:', err.message);
        }
    }

    if (pairs.length === 0) {
        const bundle = await getReplayChannelBundleCached(channel);
        appendBundleKeys(pairs, bundle, matched, kidsB64);
        if (pairs.length > 0) keySource = 'bundle-fallback';
    }

    return {
        matched,
        nowSec,
        isEnded,
        mode,
        mpdType,
        slotApiUrl,
        dashSlot,
        dashChase,
        fallbackSlot,
        fallbackChase,
        mpdUrl,
        pairs,
        keySource,
    };
}

app.get('/health', (req, res) => {
    res.status(200).json({
        status: 'ok',
        message: 'Instance is healthy',
        uptime: `${Math.floor(process.uptime())}s`,
        timestamp: new Date().toISOString()
    });
});

app.all('/api/abema/clearkey/jwk', async (req, res) => {
    const channel = typeof req.query.channel === 'string' ? req.query.channel.trim() : '';
    const forceRefresh = String(req.query.refresh || '') === '1';

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

    if (!channel || !isSafeChannelSlug(channel)) {
        return res.status(400).json({ error: 'Parameter channel wajib valid' });
    }

    const pool = await getChannelJwkKeysCached(channel, forceRefresh);
    if (!pool || pool.length === 0) {
        return res.status(404).json({ error: `No JWK keys found for channel ${channel}` });
    }

    const requestedKids = extractRequestedKidsFromReq(req);
    let keys = pool;

    if (requestedKids.length > 0) {
        const map = new Map(pool.map(item => [item.kid, item]));
        keys = requestedKids.map(k => map.get(k)).filter(Boolean);
        if (keys.length === 0) {
            return res.status(404).json({ error: 'Requested KID not found in channel JWK' });
        }
    }

    res.setHeader('X-Abema-Channel', channel);
    res.setHeader('X-Abema-Key-Count', String(keys.length));

    return res.status(200).json({
        keys,
        type: 'temporary'
    });
});

app.all('/api/abema/mpd', async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        return res.status(405).json({ status: false, message: 'Method not allowed' });
    }

    const channel = typeof req.query.channel === 'string' ? req.query.channel.trim() : '';
    const { startSec } = resolveStartWithFallback(req.query.start, true);
    const wantRedirect = String(req.query.redirect || '') === '1';
    const wantRaw = String(req.query.raw || '') === '1';

    if (!channel || Number.isNaN(startSec) || startSec <= 0) {
        return res.status(400).json({
            status: false,
            message: 'Parameter ?channel= wajib valid'
        });
    }

    try {
        const data = await resolveAbemaReplayPayload(channel, startSec);
        if (!data) {
            return res.status(404).json({
                status: false,
                message: `Slot tidak ditemukan untuk channel=${channel} start=${startSec}`
            });
        }

        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('X-Abema-Slot', data.matched.slot_id);
        res.setHeader('X-Abema-Mode', data.mode);
        res.setHeader('X-Abema-MPD-Type', data.mpdType);
        res.setHeader('X-Abema-Match-Type', data.matched.match_type);
        res.setHeader('X-Abema-Start-UTC', String(data.matched.start_at || 0));
        res.setHeader('X-Abema-End-UTC', String(data.matched.end_at || 0));

        if (wantRedirect) {
            if (req.method === 'HEAD') return res.status(302).setHeader('Location', data.mpdUrl).end();
            return res.redirect(302, data.mpdUrl);
        }

        if (wantRaw) {
            const upstream = await fetchWithTimeout(data.mpdUrl, {
                headers: {
                    'User-Agent': USER_AGENT,
                    'Origin': 'https://abema.tv',
                    'Referer': 'https://abema.tv/',
                }
            });
            if (!upstream.ok) {
                return res.status(upstream.status).send(`Gagal fetch MPD upstream (HTTP ${upstream.status})`);
            }
            const xml = await upstream.text();
            res.setHeader('Content-Type', 'application/dash+xml; charset=utf-8');
            if (req.method === 'HEAD') return res.status(200).end();
            return res.status(200).send(xml);
        }

        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        if (req.method === 'HEAD') return res.status(200).end();
        return res.status(200).send(data.mpdUrl);
    } catch (err) {
        console.error('[ABEMA-MPD] Error:', err);
        return res.status(502).json({
            status: false,
            message: 'Gagal resolve MPD Abema',
            error: err.message
        });
    }
});

app.all('/api/abema/clearkey/license', async (req, res) => {
    const channel = typeof req.query.channel === 'string' ? req.query.channel.trim() : '';

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

    if (!channel) {
        return res.status(400).json({ error: 'Parameter channel wajib diisi' });
    }

    const { startSec, fallbackUsed } = resolveStartWithFallback(req.query.start, true);
    const cacheKey = `${channel}:${startSec}`;
    const cached = abemaLicenseCache.get(cacheKey);
    let pairs = null;
    let isEndedMode = false;
    let resolvedSlotId = '';

    if (cached && (Date.now() - cached.ts) < cached.ttlMs && cached.pairs.length > 0) {
        pairs = cached.pairs;
        isEndedMode = cached.isEnded;
        resolvedSlotId = cached.slotId || '';
    } else {
        try {
            const data = await resolveAbemaReplayPayload(channel, startSec);
            if (data) {
                isEndedMode = data.isEnded;
                resolvedSlotId = data.matched.slot_id;
                pairs = Array.isArray(data.pairs) ? data.pairs : [];
                if (pairs.length > 0) {
                    const ttlMs = data.isEnded ? ABEMA_LICENSE_REPLAY_TTL_MS : ABEMA_LICENSE_CHASE_TTL_MS;
                    const entry = { ts: Date.now(), ttlMs, isEnded: data.isEnded, slotId: resolvedSlotId, pairs };
                    abemaLicenseCache.set(cacheKey, entry);
                    abemaLicenseCache.set(`${channel}:slot:${resolvedSlotId}`, entry);
                }
            }
        } catch (e) {
            console.error('[CLEARKEY-LICENSE] resolve error:', e.message);
        }
    }

    const requestedKids = extractRequestedKidsFromReq(req);

    if (!pairs || pairs.length === 0) {
        const jwkPool = await getChannelJwkKeysCached(channel, false);
        if (jwkPool.length > 0) {
            let fallbackKeys = jwkPool;
            if (requestedKids.length > 0) {
                const map = new Map(jwkPool.map(item => [item.kid, item]));
                fallbackKeys = requestedKids.map(k => map.get(k)).filter(Boolean);
            }
            if (fallbackKeys.length > 0) {
                res.setHeader('X-Abema-Key-Source', 'db-keyabm-jwk');
                return res.status(200).json({
                    keys: fallbackKeys,
                    type: 'temporary'
                });
            }
        }
        return res.status(404).json({ error: 'No keys found for this slot' });
    }

    const pairMap = new Map(pairs.map(p => [p.kidB64, p]));
    let selected = pairs;

    if (requestedKids.length > 0) {
        selected = requestedKids.map(k => pairMap.get(k)).filter(Boolean);
        if (selected.length === 0) {
            return res.status(404).json({ error: 'Requested KID not found in slot keys' });
        }
    }

    if (fallbackUsed) {
        res.setHeader('X-Abema-Start-Fallback', 'now');
    }
    if (resolvedSlotId) {
        res.setHeader('X-Abema-Slot', resolvedSlotId);
    }

    return res.status(200).json({
        keys: selected.map(p => ({ kty: 'oct', kid: p.kidB64, k: p.kB64 })),
        type: isEndedMode ? 'persistent' : 'temporary'
    });
});

app.get('/api/abema/meta', async (req, res) => {
    const channel = typeof req.query.channel === 'string' ? req.query.channel.trim() : '';
    const { startSec, fallbackUsed } = resolveStartWithFallback(req.query.start, true);
    if (!channel || Number.isNaN(startSec) || startSec <= 0) {
        return res.status(400).json({ status: false, message: 'Parameter ?channel= wajib valid' });
    }
    try {
        const data = await resolveAbemaReplayPayload(channel, startSec);
        if (!data) return res.status(404).json({ status: false, message: 'Slot tidak ditemukan' });
        const baseUrl = `${req.protocol}://${req.get('host')}`;
        const licenseUrl = `${baseUrl}/api/abema/clearkey/license?channel=${encodeURIComponent(channel)}&start=${encodeURIComponent(data.matched.start_at)}`;
        return res.json({
            status: true,
            channel,
            start_fallback_used: fallbackUsed,
            mode: data.mode,
            mpd_type: data.mpdType,
            key_source: data.keySource,
            slot: data.matched,
            mpd_url: data.mpdUrl,
            drm: {
                scheme: 'clearkey',
                license_url: licenseUrl,
                jwk_url: `${baseUrl}/api/abema/clearkey/jwk?channel=${encodeURIComponent(channel)}`,
                key_count: data.pairs.length,
            }
        });
    } catch (err) {
        return res.status(502).json({ status: false, message: err.message });
    }
});

app.all('/api/rakuten/catchup', async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        return res.status(405).json({ status: false, message: 'Method not allowed' });
    }

    const channelId = typeof req.query.channelId === 'string'
        ? req.query.channelId.trim()
        : (typeof req.query.channel === 'string' ? req.query.channel.trim() : '');
    const rawStart = req.query.utc ?? req.query.start ?? req.query.time;
    const startSec = parseUtcInputToSec(rawStart);

    if (!channelId || !/^\d+$/.test(channelId)) {
        return res.status(400).json({ status: false, message: 'Parameter ?channelId= wajib valid' });
    }
    if (Number.isNaN(startSec) || startSec <= 0) {
        return res.status(400).json({ status: false, message: 'Parameter ?utc= wajib valid' });
    }

    try {
        const dateJst = formatRakutenDateJst(startSec);
        let programs = await fetchRakutenPrograms(channelId, dateJst);
        let matched = matchRakutenProgramByTime(programs, startSec);

        if (!matched) {
            const prevDateJst = formatRakutenDateJst(startSec - 86400);
            programs = await fetchRakutenPrograms(channelId, prevDateJst);
            matched = matchRakutenProgramByTime(programs, startSec);
        }

        const episodeId = String(matched?.program?.episodeId || '').trim();
        if (!matched || !episodeId) {
            return res.status(404).json({
                status: false,
                message: `Episode tidak ditemukan untuk channelId=${channelId} utc=${startSec}`,
            });
        }

        const vodInfo = await resolveRakutenVodFromEpisodeId(episodeId, channelId);
        if (!vodInfo?.vodUrl) {
            return res.status(404).json({
                status: false,
                message: `URL VOD tidak ditemukan untuk episodeId=${episodeId}`,
            });
        }

        const baseUrl = `${req.protocol}://${req.get('host')}`;
        const redirectTarget = vodInfo.widevineToken
            ? `${baseUrl}/api/rakuten/playlist.m3u?stream=${encodeURIComponent(vodInfo.vodUrl)}&token=${encodeURIComponent(vodInfo.widevineToken)}`
            : vodInfo.vodUrl;

        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('X-Rakuten-Channel-Id', channelId);
        res.setHeader('X-Rakuten-Episode-Id', episodeId);
        res.setHeader('X-Rakuten-Match-Type', matched.matchType);

        if (req.method === 'HEAD') {
            return res.status(302).setHeader('Location', redirectTarget).end();
        }
        return res.redirect(302, redirectTarget);
    } catch (err) {
        console.error('[RAKUTEN-CATCHUP] Error:', err.message);
        return res.status(502).json({
            status: false,
            message: 'Gagal memproses catch-up Rakuten',
            error: err.message,
        });
    }
});

app.all('/api/rakuten/playlist.m3u', async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        return res.status(405).json({ status: false, message: 'Method not allowed' });
    }

    const requestId = Math.random().toString(36).substring(2, 8).toUpperCase();
    const logPrefix = `[RAKUTEN-${requestId}]`;

    const streamUrl = typeof req.query.stream === 'string' ? req.query.stream.trim() : '';
    const rawLicense = typeof req.query.license === 'string' ? req.query.license.trim() : '';
    const widevineToken = typeof req.query.token === 'string' ? req.query.token.trim() : '';

    if (!isValidHttpUrl(streamUrl)) {
        return res.status(400).json({ status: false, message: 'Parameter ?stream= wajib berupa URL http/https yang valid' });
    }

    let licenseUrl = '';
    if (isValidHttpUrl(rawLicense)) {
        licenseUrl = rawLicense;
    } else if (widevineToken) {
        licenseUrl = `${EZDRM_PROXY_PREFIX}${encodeURIComponent(widevineToken)}`;
    }

    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
    res.setHeader('Content-Disposition', 'inline; filename="rakuten.m3u"');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

    if (req.method === 'HEAD') return res.status(200).end();

    try {
        let resolvedStreamUrl = streamUrl;
        if (streamUrl.toLowerCase().includes('.m3u8')) {
            const upstreamRes = await fetchWithTimeout(streamUrl, {
                headers: {
                    'User-Agent': USER_AGENT,
                    'Referer': RAKUTEN_REFERER,
                    'Origin': 'https://channel.rakuten.co.jp',
                    'Accept': '*/*'
                }
            });

            if (upstreamRes.ok) {
                const bodyText = await upstreamRes.text();
                if (bodyText.trim().startsWith('#EXTM3U')) {
                    const absPlaylist = convertM3u8ToAbsolute(bodyText, upstreamRes.url || streamUrl);
                    const encodedData = Buffer.from(absPlaylist, 'utf8').toString('base64');
                    resolvedStreamUrl = `data:application/vnd.apple.mpegurl;base64,${encodedData}`;
                }
            }
        }

        let m3uContent = '#EXTM3U\r\n';
        if (licenseUrl) {
            m3uContent += '#KODIPROP:inputstream.adaptive.license_type=com.widevine.alpha\r\n';
            m3uContent += `#KODIPROP:inputstream.adaptive.license_key=${licenseUrl}\r\n`;
        }
        m3uContent += '#EXTINF:-1,Rakuten DRM\r\n';
        m3uContent += `${resolvedStreamUrl}\r\n`;

        console.log(`${logPrefix} Berhasil melayani playlist Rakuten (hasLicense=${Boolean(licenseUrl)})`);
        return res.status(200).send(m3uContent);
    } catch (error) {
        console.error(`${logPrefix} Gagal memproses playlist Rakuten: ${error.message}`);
        return res.status(502).json({ status: false, message: 'Gagal memproses playlist Rakuten', error: error.message });
    }
});

app.get('/api/playlist', async (req, res) => {
    const shortCode = typeof req.query.id === 'string' ? req.query.id.trim() : '';
    const requestId = Math.random().toString(36).substring(2, 8).toUpperCase();
    const logPrefix = `[REQ-${requestId}]`;

    if (!shortCode || !/^[A-Za-z0-9_-]{2,64}$/.test(shortCode)) {
        return res.status(400).json({
            status: false,
            message: 'Parameter ?id= (kode video) wajib diisi dan valid'
        });
    }

    let dom = null;

    try {
        const appJsPath = path.join(__dirname, 'app.js');
        if (!fs.existsSync(appJsPath)) {
            throw new Error('File app.js tidak ditemukan di server.');
        }
        const appJsContent = fs.readFileSync(appJsPath, 'utf8');

        const embedUrl = `${TARGET_HOST}/embed/${shortCode}?token=${FIXED_TOKEN}`;
        const pageResponse = await fetchWithTimeout(embedUrl, {
            headers: {
                'User-Agent': USER_AGENT,
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Accept-Language': 'en-US,en;q=0.9,id;q=0.8',
                'Referer': TARGET_HOST + '/'
            }
        });

        if (!pageResponse.ok) {
            throw new Error(`Gagal mengambil halaman embed. Status HTTP: ${pageResponse.status}`);
        }

        const rawHtml = await pageResponse.text();
        const rawCookies = pageResponse.headers.getSetCookie
            ? pageResponse.headers.getSetCookie().join('; ')
            : (pageResponse.headers.get('set-cookie') || '');

        const match = rawHtml.match(/getPlaylist\(\s*[`'"]([a-f0-9]{32})[`'"]\s*\)/i);
        const longId = match ? match[1] : null;
        if (!longId) {
            throw new Error('Gagal menemukan ID video panjang pada pemanggilan getPlaylist() di HTML embed.');
        }

        const cleanHtml = rawHtml.replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '');

        dom = new JSDOM(cleanHtml, {
            runScripts: 'dangerously',
            url: embedUrl,
            pretendToBeVisual: true
        });

        const { window } = dom;
        window.alert = () => {};
        if (window.location) window.location.reload = () => {};

        Object.defineProperty(window, 'navigator', {
            value: {
                userAgent: USER_AGENT,
                appVersion: USER_AGENT,
                platform: 'Win32',
                language: 'en-US',
                languages: ['en-US', 'en'],
                cookieEnabled: true,
                onLine: true
            },
            writable: true,
            configurable: true
        });

        Object.defineProperty(window, 'screen', {
            value: { width: 1920, height: 1080, availWidth: 1920, availHeight: 1040, colorDepth: 24, pixelDepth: 24 },
            writable: true,
            configurable: true
        });

        Object.defineProperty(window, 'crypto', {
            value: crypto.webcrypto || globalThis.crypto,
            configurable: true,
            writable: true
        });

        window.Headers = globalThis.Headers;
        window.Request = globalThis.Request;
        window.Response = globalThis.Response;
        window.TextEncoder = globalThis.TextEncoder;
        window.TextDecoder = globalThis.TextDecoder;
        window.URL = globalThis.URL;
        window.URLSearchParams = globalThis.URLSearchParams;
        window.Uint8Array = globalThis.Uint8Array;
        window.ArrayBuffer = globalThis.ArrayBuffer;

        window.fetch = async function(resource, config = {}) {
            let urlStr = typeof resource === 'string' ? resource : (resource.url || resource.href || String(resource));
            if (!urlStr.startsWith('http')) {
                if (!urlStr.startsWith('/')) urlStr = '/' + urlStr;
                urlStr = TARGET_HOST + urlStr;
            }

            const mergedHeaders = {
                'User-Agent': USER_AGENT,
                'Accept': 'application/json, text/javascript, */*; q=0.01',
                'Accept-Language': 'en-US,en;q=0.9,id;q=0.8',
                'X-Requested-With': 'XMLHttpRequest',
                'Referer': embedUrl,
                'Origin': TARGET_HOST,
                'Cookie': rawCookies,
                'Sec-Fetch-Dest': 'empty',
                'Sec-Fetch-Mode': 'cors',
                'Sec-Fetch-Site': 'same-origin',
                ...(config.headers || {})
            };

            return await fetchWithTimeout(urlStr, { ...config, headers: mergedHeaders });
        };

        window.eval(appJsContent);

        if (typeof window.getPlaylist !== 'function') {
            throw new Error('Fungsi window.getPlaylist tidak ditemukan setelah mengeksekusi app.js.');
        }

        const result = await window.getPlaylist(longId);

        let m3u8TargetUrl = null;
        if (typeof result === 'string') {
            m3u8TargetUrl = result;
        } else if (result && typeof result === 'object') {
            m3u8TargetUrl = result.encrypted || result.file || result.url || result.playlist || (Array.isArray(result) && (result[0]?.file || result[0]?.url));
        }

        if (!m3u8TargetUrl) {
            throw new Error(`Gagal mengekstrak URL M3U8. Data yang diterima: ${JSON.stringify(result)}`);
        }

        if (!m3u8TargetUrl.startsWith('http')) {
            if (!m3u8TargetUrl.startsWith('/')) m3u8TargetUrl = '/' + m3u8TargetUrl;
            m3u8TargetUrl = TARGET_HOST + m3u8TargetUrl;
        }

        const m3u8Response = await fetchWithTimeout(m3u8TargetUrl, {
            headers: {
                'User-Agent': USER_AGENT,
                'Referer': embedUrl,
                'Cookie': rawCookies,
                'Origin': TARGET_HOST,
                'Accept': '*/*'
            }
        });

        if (!m3u8Response.ok) {
            throw new Error(`Gagal mengunduh playlist. Status HTTP: ${m3u8Response.status}`);
        }

        const rawM3u8Text = await m3u8Response.text();
        const modifiedM3u8 = convertM3u8ToAbsolute(rawM3u8Text, m3u8TargetUrl);

        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
        res.setHeader('Content-Disposition', `inline; filename="${shortCode}.m3u8"`);
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

        return res.status(200).send(modifiedM3u8);
    } catch (error) {
        console.error(`${logPrefix} [API ERROR EXCEPTION] ${error.message}`);
        return res.status(500).json({
            status: false,
            message: 'Gagal memproses playlist',
            error: error.message
        });
    } finally {
        if (dom && dom.window) {
            dom.window.close();
        }
    }
});

app.get('/', (req, res) => {
    res.json({ status: true, message: 'Server API M3U8 Proxy Aktif!' });
});

app.listen(PORT, '0.0.0.0', () => {
    console.log(`API Server berjalan pada port ${PORT}`);
});