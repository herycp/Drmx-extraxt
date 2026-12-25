const express = require('express');
const cors = require('cors');
const { JSDOM } = require('jsdom');
const fs = require('fs');
const path = require('path');
const crypto = require('node:crypto');

const app = express();
const PORT = process.env.PORT || 8000;

app.set('trust proxy', 1);

// Konfigurasi Target Domain Embed
const TARGET_HOST = 'https://dunexali.ink';
const FIXED_TOKEN = 'b8e7277e57d09b21cc66ab3e2977';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

// Konfigurasi Rakuten Channel Proxy
const RAKUTEN_REFERER = 'https://channel.rakuten.co.jp/';
const EZDRM_PROXY_PREFIX = 'https://widevine-dash.ezdrm.com/proxy?pX=97B7F0&token=';

// Konfigurasi Abema Replay Proxy
const ABEMA_SCHEDULE_URL = 'https://raw.githubusercontent.com/herycp/epg-Abema/refs/heads/main/dist/epg/catchup_slots.json';
const ABEMA_PLAYLIST_URL = 'https://raw.githubusercontent.com/herycp/Playlist-abema/refs/heads/main/playlist.m3u';
const ABEMA_REPLAY_RAW_BASE = 'https://raw.githubusercontent.com/herycp/replay-abema/refs/heads/main';
const ABEMA_IO_API = 'https://api.abema.io';
const ABEMA_VOD_CDN_BASE = 'https://vod-abematv.akamaized.net';
const ABEMA_CACHE_TTL_MS = 5 * 60 * 1000;
const ABEMA_LICENSE_TTL_MS = 10 * 60 * 1000;
const ZERO_UUID_B64URL = 'AAAAAAAAAAAAAAAAAAAAAA';

const abemaCache = {
    schedule: { ts: 0, data: null },
    playlistKeys: { ts: 0, byKidB64: new Map(), bySlot: new Map() },
    replayChannels: new Map(),
};

const abemaLicenseCache = new Map();

app.use(cors());
app.use(express.json({ type: ['application/json', 'application/*+json'], limit: '1mb' }));
app.use(express.text({ type: ['text/plain'], limit: '1mb' }));
app.use(express.raw({ type: ['application/octet-stream'], limit: '1mb' }));

// Helper: Mengubah URL relatif di dalam file M3U8 menjadi URL absolut
function convertM3u8ToAbsolute(m3u8Text, baseUrlStr) {
    const baseUrl = new URL(baseUrlStr);
    return m3u8Text.split('\n').map(line => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) return line;
        try {
            return new URL(trimmed, baseUrl.href).href;
        } catch (e) {
            return line;
        }
    }).join('\n');
}

// Helper: Validasi URL http/https
function isValidHttpUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return false;
    try {
        const parsed = new URL(rawUrl);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch (_) {
        return false;
    }
}

function parseStartUtc(raw) {
    if (raw === undefined || raw === null) return NaN;
    const s = String(raw).trim();
    if (!s) return NaN;
    if (/^\d+$/.test(s)) {
        const n = Number(s);
        return n > 1e12 ? Math.floor(n / 1000) : n;
    }
    const ms = Date.parse(s);
    return Number.isNaN(ms) ? NaN : Math.floor(ms / 1000);
}

// Normalisasi KID / K ke base64url tanpa padding
function toB64Url16(val) {
    if (!val) return '';
    const s = String(val).trim();
    const hexCandidate = s.replace(/-/g, '').toLowerCase();
    if (/^[0-9a-f]{32}$/.test(hexCandidate)) {
        return Buffer.from(hexCandidate, 'hex').toString('base64url');
    }
    const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4);
    try {
        const buf = Buffer.from(b64, 'base64');
        if (buf.length === 16) return buf.toString('base64url');
    } catch (_) {}
    return s.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Konversi base64url ke hex (untuk drm_legacy)
function toHexFromB64Url(b64url) {
    if (!b64url) return '';
    try {
        const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
        const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
        const buf = Buffer.from(padded, 'base64');
        return buf.toString('hex');
    } catch (_) {
        return '';
    }
}

async function getAbemaScheduleCached() {
    const now = Date.now();
    if (abemaCache.schedule.data && (now - abemaCache.schedule.ts) < ABEMA_CACHE_TTL_MS) {
        return abemaCache.schedule.data;
    }
    const res = await globalThis.fetch(ABEMA_SCHEDULE_URL, { headers: { 'User-Agent': USER_AGENT } });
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
            const kidB64 = toB64Url16(m[1]);
            const kB64 = toB64Url16(m[2]);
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
    const res = await globalThis.fetch(ABEMA_PLAYLIST_URL, { headers: { 'User-Agent': USER_AGENT } });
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
    const res = await globalThis.fetch(url, { headers: { 'User-Agent': USER_AGENT } });
    if (!res.ok) return null;
    const data = await res.json();
    abemaCache.replayChannels.set(channel, { ts: now, data });
    return data;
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
        if (slotId && startSec >= s && (e === 0 || startSec <= e)) {
            return { start_at: s, end_at: e, slot_id: slotId, program_id: programId, match_type: 'exact_range' };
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
    const res = await globalThis.fetch(mpdUrl, {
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
            const b64 = toB64Url16(tok);
            if (b64 && b64 !== ZERO_UUID_B64URL) {
                kids.add(b64);
            }
        }
    }
    return [...kids];
}

// Menghitung durasi positif untuk #EXTINF
function computeExtinfDuration(matched, startSec, nowSec, fallbackSec = 1800) {
    const s = Number(matched?.start_at || 0);
    const e = Number(matched?.end_at || 0);

    if (s > 0 && e > s) {
        if (nowSec > s && nowSec < e) {
            return Math.max(1, nowSec - s);
        }
        return Math.max(1, e - s);
    }

    if (s > 0 && nowSec > s) {
        return Math.max(1, nowSec - s);
    }

    if (Number.isFinite(startSec) && startSec > 0 && nowSec > startSec) {
        return Math.max(1, nowSec - startSec);
    }

    return Math.max(1, fallbackSec);
}

// Helper terpusat resolve slot, MPD (chase vs slot), dan ClearKey
async function resolveAbemaReplayPayload(channel, startSec) {
    const scheduleDoc = await getAbemaScheduleCached();
    const matched = matchSlotFromSchedule(scheduleDoc, channel, startSec);
    if (!matched) {
        return null;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    // end_at belum lewat => chase; end_at sudah lewat => slot
    const isEnded = matched.end_at > 0 && nowSec >= matched.end_at;
    const mode = isEnded ? 'replay_archive' : 'chase_live';
    const mpdType = isEnded ? 'slot' : 'chase';
    const durationSec = computeExtinfDuration(matched, startSec, nowSec);
    const slotApiUrl = `${ABEMA_IO_API}/v1/media/slots/${encodeURIComponent(matched.slot_id)}`;

    const fallbackSlot = `${ABEMA_VOD_CDN_BASE}/slot/${encodeURIComponent(matched.slot_id)}/manifest.mpd`;
    const fallbackChase = `${ABEMA_VOD_CDN_BASE}/chase/slot/${encodeURIComponent(matched.slot_id)}/manifest.mpd`;

    let dashSlot = '';
    let dashChase = '';

    try {
        const slotRes = await globalThis.fetch(slotApiUrl, {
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

    // Prioritas: sesuai status endAt (chase jika belum lewat, slot jika sudah lewat), lalu fallback pola CDN
    const mpdUrl = isEnded
        ? (dashSlot || fallbackSlot || dashChase || fallbackChase)
        : (dashChase || fallbackChase || dashSlot || fallbackSlot);

    const kidsB64 = mpdUrl ? await extractKidsFromMpdUrl(mpdUrl) : [];
    const pairs = [];

    if (!isEnded) {
        try {
            const pl = await getPlaylistKeysCached();
            for (const kid of kidsB64) {
                const found = pl.byKidB64.get(kid);
                if (found && !pairs.some(p => p.kidB64 === found.kidB64)) {
                    pairs.push(found);
                }
            }
            if (pairs.length === 0 && pl.bySlot.has(matched.slot_id)) {
                for (const entry of pl.bySlot.get(matched.slot_id)) {
                    if (!pairs.some(p => p.kidB64 === entry.kidB64)) {
                        pairs.push(entry);
                    }
                }
            }
        } catch (err) {
            console.warn('[ABEMA-CHASE] Gagal ambil playlist keys:', err.message);
        }
    } else {
        const bundle = await getReplayChannelBundleCached(channel);
        const slotRec = bundle?.slots?.[matched.slot_id];
        const keysArr = Array.isArray(slotRec?.keys) ? slotRec.keys : [];
        for (const item of keysArr) {
            const kidB64 = toB64Url16(item?.kid);
            const kB64 = toB64Url16(item?.k);
            if (kidB64 && kB64 && kidB64 !== ZERO_UUID_B64URL) {
                if (kidsB64.length === 0 || kidsB64.includes(kidB64)) {
                    if (!pairs.some(p => p.kidB64 === kidB64)) {
                        pairs.push({ kidB64, kB64 });
                    }
                }
            }
        }
    }

    const keyPairsStr = pairs.map(p => `${p.kidB64}:${p.kB64}`).join(',');
    const title = `Abema ${channel} (${matched.slot_id}) [${mode}]`;

    return {
        matched,
        nowSec,
        isEnded,
        mode,
        mpdType,
        durationSec,
        slotApiUrl,
        dashSlot,
        dashChase,
        fallbackSlot,
        fallbackChase,
        mpdUrl,
        streamLink: mpdUrl,
        pairs,
        keyPairsStr,
        title,
    };
}

// Health Check
app.get('/health', (req, res) => {
    res.status(200).json({
        status: 'ok',
        message: 'Instance is healthy',
        uptime: `${Math.floor(process.uptime())}s`,
        timestamp: new Date().toISOString()
    });
});

// Endpoint khusus: HANYA mengembalikan MPD (URL saja / redirect / raw XML)
// - default        => text/plain berisi URL MPD
// - ?redirect=1    => 302 redirect ke URL MPD
// - ?raw=1         => fetch dan kirim isi MPD (application/dash+xml)
app.all('/api/abema/mpd', async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        return res.status(405).json({ status: false, message: 'Method not allowed' });
    }

    const channel = typeof req.query.channel === 'string' ? req.query.channel.trim() : '';
    const startSec = parseStartUtc(req.query.start);
    const wantRedirect = String(req.query.redirect || '') === '1';
    const wantRaw = String(req.query.raw || '') === '1';

    if (!channel || Number.isNaN(startSec) || startSec <= 0) {
        return res.status(400).json({
            status: false,
            message: 'Parameter ?channel= dan ?start= (epoch UTC detik) wajib valid'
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
        res.setHeader('X-Abema-MPD-Type', data.mpdType); // chase | slot
        res.setHeader('X-Abema-End-UTC', String(data.matched.end_at || 0));

        if (wantRedirect) {
            if (req.method === 'HEAD') return res.status(302).setHeader('Location', data.mpdUrl).end();
            return res.redirect(302, data.mpdUrl);
        }

        if (wantRaw) {
            const upstream = await globalThis.fetch(data.mpdUrl, {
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

// Endpoint ClearKey License Server (cadangan)
app.all('/api/abema/clearkey/license', async (req, res) => {
    const channel = typeof req.query.channel === 'string' ? req.query.channel.trim() : '';
    const startSec = parseStartUtc(req.query.start);

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

    if (!channel || Number.isNaN(startSec) || startSec <= 0) {
        return res.status(400).json({ error: 'Parameter channel dan start wajib valid' });
    }

    const cacheKey = `${channel}:${startSec}`;
    const cached = abemaLicenseCache.get(cacheKey);
    let pairs = null;

    if (cached && (Date.now() - cached.ts) < ABEMA_LICENSE_TTL_MS) {
        pairs = cached.pairs;
    } else {
        try {
            const data = await resolveAbemaReplayPayload(channel, startSec);
            if (data && Array.isArray(data.pairs)) {
                pairs = data.pairs;
                abemaLicenseCache.set(cacheKey, { ts: Date.now(), pairs });
            }
        } catch (e) {
            console.error('[CLEARKEY-LICENSE] resolve error:', e.message);
        }
    }

    if (!pairs || pairs.length === 0) {
        return res.status(404).json({ error: 'No keys found for this slot' });
    }

    let requestedKids = [];
    if (req.body) {
        let bodyJson = null;
        if (Buffer.isBuffer(req.body)) {
            const utf8 = req.body.toString('utf8').trim();
            if (utf8.startsWith('{')) {
                try { bodyJson = JSON.parse(utf8); } catch (_) {}
            } else if (req.body.length > 0 && req.body.length % 16 === 0) {
                for (let i = 0; i < req.body.length; i += 16) {
                    requestedKids.push(req.body.subarray(i, i + 16).toString('base64url'));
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
            requestedKids = bodyJson.kids.map(k => toB64Url16(k));
        }
    }

    let selected = pairs;
    if (requestedKids.length > 0) {
        const filtered = pairs.filter(p => requestedKids.includes(p.kidB64));
        if (filtered.length > 0) selected = filtered;
    }

    return res.status(200).json({
        keys: selected.map(p => ({ kty: 'oct', kid: p.kidB64, k: p.kB64 })),
        type: 'temporary'
    });
});

// Proxy Playlist Rakuten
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
        console.warn(`${logPrefix} URL stream tidak valid: ${streamUrl}`);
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

    if (req.method === 'HEAD') {
        return res.status(200).end();
    }

    try {
        let resolvedStreamUrl = streamUrl;
        if (streamUrl.toLowerCase().includes('.m3u8')) {
            const upstreamRes = await globalThis.fetch(streamUrl, {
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

// Proxy Replay Abema — format minimalis + durasi dihitung + chase/slot otomatis
app.all('/api/abema/replay.m3u', async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        return res.status(405).json({ status: false, message: 'Method not allowed' });
    }

    const channel = typeof req.query.channel === 'string' ? req.query.channel.trim() : '';
    const startSec = parseStartUtc(req.query.start);

    if (!channel || Number.isNaN(startSec) || startSec <= 0) {
        return res.status(400).json({
            status: false,
            message: 'Parameter ?channel= dan ?start= (epoch UTC detik) wajib valid'
        });
    }

    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
    res.setHeader('Content-Disposition', `inline; filename="${channel}_replay.m3u"`);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

    if (req.method === 'HEAD') {
        return res.status(200).end();
    }

    try {
        const data = await resolveAbemaReplayPayload(channel, startSec);
        if (!data) {
            return res.status(404).json({
                status: false,
                message: `Slot tidak ditemukan untuk channel=${channel} start=${startSec}`
            });
        }

        let licenseKeyJson = '';
        if (data.pairs && data.pairs.length > 0) {
            const keyDoc = {
                keys: data.pairs.map(p => ({
                    kid: p.kidB64,
                    k: p.kB64,
                    kty: 'oct'
                })),
                type: 'temporary'
            };
            licenseKeyJson = JSON.stringify(keyDoc);
        }

        let m3u = '#EXTM3U\r\n';
        m3u += `#EXTINF:${data.durationSec} tvg-id="${data.matched.slot_id}" group-title="Slot Extractor", ${data.title}\r\n`;
        if (licenseKeyJson) {
            m3u += '#KODIPROP:inputstream.adaptive.license_type=clearkey\r\n';
            m3u += `#KODIPROP:inputstream.adaptive.license_key=${licenseKeyJson}\r\n`;
        }
        m3u += `${data.streamLink}\r\n`;

        return res.status(200).send(m3u);
    } catch (err) {
        console.error('[ABEMA-REPLAY] Error:', err);
        return res.status(502).json({
            status: false,
            message: 'Gagal memproses replay Abema',
            error: err.message
        });
    }
});

// Eksperimen OTV Media Library JSON
app.all('/api/abema/replay.otv', async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        return res.status(405).json({ status: false, message: 'Method not allowed' });
    }

    const channel = typeof req.query.channel === 'string' ? req.query.channel.trim() : '';
    const startSec = parseStartUtc(req.query.start);

    if (!channel || Number.isNaN(startSec) || startSec <= 0) {
        return res.status(400).json({
            status: false,
            message: 'Parameter ?channel= dan ?start= (epoch UTC detik) wajib valid'
        });
    }

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `inline; filename="${channel}_replay.otv"`);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

    if (req.method === 'HEAD') {
        return res.status(200).end();
    }

    try {
        const data = await resolveAbemaReplayPayload(channel, startSec);
        if (!data) {
            return res.status(404).json({
                status: false,
                message: `Slot tidak ditemukan untuk channel=${channel} start=${startSec}`
            });
        }

        const drmKeysObj = Object.fromEntries(data.pairs.map(p => [p.kidB64, p.kB64]));

        const otvDoc = {
            version: 1,
            type: 'media_library',
            items: [
                {
                    id: `${channel}:${data.matched.slot_id}:${startSec}`,
                    title: data.title,
                    url: data.streamLink,
                    duration: data.durationSec,
                    start: data.matched.start_at || startSec,
                    end: data.matched.end_at || (startSec + data.durationSec),
                    group: 'Abema Replay',
                    meta: {
                        channel,
                        slot_id: data.matched.slot_id,
                        mode: data.mode,
                        mpd_type: data.mpdType,
                        slot_api: data.slotApiUrl,
                        mpd_slot: data.dashSlot || data.fallbackSlot || null,
                        mpd_chase: data.dashChase || data.fallbackChase || null,
                    },
                    drm: data.pairs.length > 0 ? {
                        type: 'clearkey',
                        keys: drmKeysObj,
                        license_key: data.keyPairsStr,
                    } : null,
                }
            ]
        };

        return res.status(200).json(otvDoc);
    } catch (err) {
        console.error('[ABEMA-REPLAY-OTV] Error:', err);
        return res.status(502).json({
            status: false,
            message: 'Gagal memproses replay Abema OTV',
            error: err.message
        });
    }
});

app.get('/api/playlist', async (req, res) => {
    const { id: shortCode } = req.query;

    const requestId = Math.random().toString(36).substring(2, 8).toUpperCase();
    const logPrefix = `[REQ-${requestId}]`;

    console.log(`\n==================================================`);
    console.log(`${logPrefix} Request Playlist Baru | ID Video: ${shortCode}`);
    console.log(`==================================================`);

    if (!shortCode) {
        console.error(`${logPrefix} Validation Error: Parameter ?id= kosong.`);
        return res.status(400).json({
            status: false,
            message: 'Parameter ?id= (kode video) wajib diisi'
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
        console.log(`${logPrefix} [STEP 1] Embed URL: ${embedUrl}`);

        console.log(`${logPrefix} [STEP 2] Mengambil HTML halaman embed...`);
        const pageResponse = await globalThis.fetch(embedUrl, {
            headers: {
                'User-Agent': USER_AGENT,
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Accept-Language': 'en-US,en;q=0.9,id;q=0.8',
                'Referer': TARGET_HOST + '/'
            }
        });

        console.log(`${logPrefix} [STEP 2 Status]: ${pageResponse.status} ${pageResponse.statusText}`);

        if (!pageResponse.ok) {
            const errBody = await pageResponse.text();
            console.error(`${logPrefix} [STEP 2 Error Body Preview]: ${errBody.substring(0, 300)}`);
            throw new Error(`Gagal mengambil halaman embed. Status HTTP: ${pageResponse.status}`);
        }

        const rawHtml = await pageResponse.text();
        const rawCookies = pageResponse.headers.getSetCookie
            ? pageResponse.headers.getSetCookie().join('; ')
            : (pageResponse.headers.get('set-cookie') || '');

        const match = rawHtml.match(/getPlaylist\(\s*[`'"]([a-f0-9]{32})[`'"]\s*\)/i);
        const longId = match ? match[1] : null;

        if (!longId) {
            console.error(`${logPrefix} [STEP 3 Match Fail] Regex getPlaylist() tidak cocok dengan HTML.`);
            throw new Error('Gagal menemukan ID video panjang pada pemanggilan getPlaylist() di HTML embed.');
        }

        console.log(`${logPrefix} [STEP 3] ID Panjang Ditemukan: ${longId}`);

        const cleanHtml = rawHtml.replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '');

        dom = new JSDOM(cleanHtml, {
            runScripts: 'dangerously',
            url: embedUrl,
            pretendToBeVisual: true
        });

        const { window } = dom;

        window.alert = () => {};
        if (window.location) {
            window.location.reload = () => {};
        }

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
                if (!urlStr.startsWith('/')) {
                    urlStr = '/' + urlStr;
                }
                urlStr = TARGET_HOST + urlStr;
            }

            console.log(`${logPrefix} [JSDOM Fetch Outgoing]: ${config.method || 'GET'} -> ${urlStr}`);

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

            return await globalThis.fetch(urlStr, {
                ...config,
                headers: mergedHeaders
            });
        };

        window.eval(appJsContent);

        if (typeof window.getPlaylist !== 'function') {
            throw new Error('Fungsi window.getPlaylist tidak ditemukan setelah mengeksekusi app.js.');
        }

        console.log(`${logPrefix} Memanggil window.getPlaylist('${longId}')...`);
        const result = await window.getPlaylist(longId);

        console.log(`${logPrefix} [RAW RESULT DUMP]:`, JSON.stringify(result, null, 2));

        let m3u8TargetUrl = null;
        if (typeof result === 'string') {
            m3u8TargetUrl = result;
        } else if (result && typeof result === 'object') {
            m3u8TargetUrl = result.encrypted || result.file || result.url || result.playlist || (Array.isArray(result) && (result[0]?.file || result[0]?.url));
        }

        if (!m3u8TargetUrl) {
            console.error(`${logPrefix} [Ekstraksi Gagal] Hasil dari getPlaylist tidak memiliki property URL valid.`);
            throw new Error(`Gagal mengekstrak URL M3U8. Data yang diterima: ${JSON.stringify(result)}`);
        }

        if (!m3u8TargetUrl.startsWith('http')) {
            if (!m3u8TargetUrl.startsWith('/')) {
                m3u8TargetUrl = '/' + m3u8TargetUrl;
            }
            m3u8TargetUrl = TARGET_HOST + m3u8TargetUrl;
        }

        console.log(`${logPrefix} Target Playlist URL: ${m3u8TargetUrl}`);

        console.log(`${logPrefix} Mengunduh M3U8 dari target URL...`);
        const m3u8Response = await globalThis.fetch(m3u8TargetUrl, {
            headers: {
                'User-Agent': USER_AGENT,
                'Referer': embedUrl,
                'Cookie': rawCookies,
                'Origin': TARGET_HOST,
                'Accept': '*/*'
            }
        });

        console.log(`${logPrefix} Status Download Playlist: ${m3u8Response.status} ${m3u8Response.statusText}`);

        if (!m3u8Response.ok) {
            const errText = await m3u8Response.text();
            console.error(`${logPrefix} Error Body: ${errText.substring(0, 300)}`);
            throw new Error(`Gagal mengunduh playlist. Status HTTP: ${m3u8Response.status}`);
        }

        const rawM3u8Text = await m3u8Response.text();
        const modifiedM3u8 = convertM3u8ToAbsolute(rawM3u8Text, m3u8TargetUrl);
        console.log(`${logPrefix} Selesai! Mengirimkan file M3U8 ke user.`);

        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
        res.setHeader('Content-Disposition', `inline; filename="${shortCode}.m3u8"`);
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

        return res.status(200).send(modifiedM3u8);
    } catch (error) {
        console.error(`\n==================================================`);
        console.error(`${logPrefix} [API ERROR EXCEPTION]`);
        console.error(`${logPrefix} Message: ${error.message}`);
        console.error(`${logPrefix} Stack Trace:\n`, error.stack);
        console.error(`==================================================\n`);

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