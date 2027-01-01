/**
 * Server-side authorization helpers for Chatti Workers (Tier 1 hardening).
 *
 * These helpers implement backend-only mitigations that preserve the existing
 * web/mobile contract (no Authorization header or client changes required).
 * They are NOT a substitute for server-issued session tokens: userId and
 * deviceId are still client-supplied identifiers. Full cryptographic
 * authentication requires the Tier 2 contract change described in
 * docs/SECURITY-AUTHZ.md (needs Staff approval, including mobile clients).
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const TICKET_TTL_MS = 15 * 60 * 1000;
const SIGNING_KEY_KV = 'roomauth:signing-key';

function b64urlEncode(bytes) {
    let binary = '';
    for (const byte of bytes) {
        binary += String.fromCharCode(byte);
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function b64urlDecode(value) {
    let normalized = value.replace(/-/g, '+').replace(/_/g, '/');
    while (normalized.length % 4 !== 0) {
        normalized += '=';
    }
    const binary = atob(normalized);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

async function getSigningKey(env) {
    if (typeof env.ROOM_AUTH_SECRET === 'string' && env.ROOM_AUTH_SECRET.length >= 16) {
        return textEncoder.encode(env.ROOM_AUTH_SECRET);
    }
    const stored = await env.ROOMS_KV.get(SIGNING_KEY_KV);
    if (stored) {
        return b64urlDecode(stored);
    }
    const generated = crypto.getRandomValues(new Uint8Array(32));
    await env.ROOMS_KV.put(SIGNING_KEY_KV, b64urlEncode(generated));
    return generated;
}

async function hmacSign(keyBytes, message) {
    const key = await crypto.subtle.importKey(
        'raw',
        keyBytes,
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign'],
    );
    return new Uint8Array(await crypto.subtle.sign('HMAC', key, textEncoder.encode(message)));
}

function timingSafeEqual(a, b) {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i += 1) {
        diff |= a[i] ^ b[i];
    }
    return diff === 0;
}

/**
 * Short-lived, room-scoped, HMAC-signed ticket proving that the caller supplied
 * the correct room password (or owner identity) during an authenticated HTTP call.
 * Bound to roomId and optionally to userId; never exposed in createRoom/listRooms.
 */
export async function issueRoomTicket(env, { roomId, userId = null, ttlMs = TICKET_TTL_MS }) {
    const payload = {
        rid: roomId,
        uid: userId ? String(userId).toLowerCase() : null,
        exp: Date.now() + ttlMs,
        nonce: b64urlEncode(crypto.getRandomValues(new Uint8Array(8))),
    };
    const body = b64urlEncode(textEncoder.encode(JSON.stringify(payload)));
    const signature = b64urlEncode(await hmacSign(await getSigningKey(env), body));
    return `${body}.${signature}`;
}

export async function verifyRoomTicket(env, roomId, ticket, userId = null) {
    if (typeof ticket !== 'string' || !ticket || typeof roomId !== 'string' || !roomId) {
        return false;
    }
    const parts = ticket.split('.');
    if (parts.length !== 2) return false;
    const [body, signature] = parts;
    try {
        const expected = b64urlEncode(await hmacSign(await getSigningKey(env), body));
        if (!timingSafeEqual(textEncoder.encode(expected), textEncoder.encode(signature))) {
            return false;
        }
        const payload = JSON.parse(textDecoder.decode(b64urlDecode(body)));
        if (payload.rid !== roomId) return false;
        if (typeof payload.exp !== 'number' || payload.exp < Date.now()) return false;
        if (payload.uid && (!userId || String(userId).toLowerCase() !== payload.uid)) return false;
        return true;
    } catch {
        return false;
    }
}

/**
 * Verify that a client-supplied (userId, deviceId) pair matches the canonical
 * user record in KV. This is an interim mitigation (Tier 1), not strong auth.
 */
export async function verifyDeviceBinding(env, userId, deviceId) {
    if (typeof userId !== 'string' || !userId || typeof deviceId !== 'string' || !deviceId) {
        return { ok: false, status: 400, error: 'userId y deviceId son obligatorios' };
    }
    const raw = await env.ROOMS_KV.get(`user:id:${userId}`);
    if (!raw) {
        return { ok: false, status: 404, error: 'Usuario no encontrado' };
    }
    let user;
    try {
        user = JSON.parse(raw);
    } catch {
        return { ok: false, status: 500, error: 'Corrupt user record' };
    }
    if (user.deviceId !== deviceId) {
        return { ok: false, status: 403, error: 'Device binding mismatch' };
    }
    const indexed = await env.ROOMS_KV.get(`user:device:${deviceId}`);
    if (indexed) {
        try {
            const indexedUser = JSON.parse(indexed);
            if (indexedUser.userId !== userId) {
                return { ok: false, status: 403, error: 'Device binding mismatch' };
            }
        } catch {
            return { ok: false, status: 500, error: 'Corrupt device index' };
        }
    }
    return { ok: true, user };
}

/**
 * Room authorization record (stored under `roomauth:<roomId>`).
 * Never exposed in /api/rooms or createRoom responses.
 */
export async function loadRoomAuth(env, roomId) {
    if (typeof roomId !== 'string' || !roomId) return null;
    const raw = await env.ROOMS_KV.get(`roomauth:${roomId}`);
    if (!raw) return null;
    try {
        return JSON.parse(raw);
    } catch {
        return null;
    }
}

export async function saveRoomAuth(env, roomId, record) {
    await env.ROOMS_KV.put(`roomauth:${roomId}`, JSON.stringify(record));
}

export function isProtectedRoom(auth) {
    return !!auth && (auth.isPrivate === true || auth.hasPassword === true || !!auth.passwordHash);
}

/**
 * Canonical DM participant record (stored under `dm:participants:<conversationId>`).
 * Comparison is case-insensitive to match web's recipient normalization.
 */
export async function saveDmParticipants(env, conversationId, participants) {
    const unique = [...new Set(participants.filter(p => typeof p === 'string' && p))];
    if (unique.length < 2) return;
    const raw = await env.ROOMS_KV.get(`dm:participants:${conversationId}`);
    let createdAt = Date.now();
    if (raw) {
        try {
            createdAt = JSON.parse(raw).createdAt || createdAt;
        } catch {
            // Ignore corrupt legacy record and recreate it.
        }
    }
    await env.ROOMS_KV.put(`dm:participants:${conversationId}`, JSON.stringify({
        conversationId,
        participants: unique,
        createdAt,
    }));
}

export async function loadDmParticipants(env, conversationId) {
    if (typeof conversationId !== 'string' || !conversationId) return null;
    const raw = await env.ROOMS_KV.get(`dm:participants:${conversationId}`);
    if (!raw) return null;
    try {
        const record = JSON.parse(raw);
        return Array.isArray(record.participants) ? record.participants : null;
    } catch {
        return null;
    }
}

/**
 * Resolve canonical DM participants, lazily migrating legacy conversations
 * that predate `dm:participants:<conversationId>` from their existing
 * `dm:conversation:<userId>:<conversationId>` metadata.
 */
export async function resolveDmParticipants(env, conversationId) {
    const existing = await loadDmParticipants(env, conversationId);
    if (existing) return existing;
    if (!env?.ROOMS_KV?.list || typeof conversationId !== 'string' || !conversationId) {
        return null;
    }

    const suffix = `:${conversationId}`;
    let cursor = null;
    do {
        const page = await env.ROOMS_KV.list({ prefix: 'dm:conversation:', cursor, limit: 1000 });
        for (const key of page.keys || []) {
            if (!key.name.endsWith(suffix)) continue;
            const raw = await env.ROOMS_KV.get(key.name);
            if (!raw) continue;
            try {
                const participants = JSON.parse(raw)?.participants;
                if (Array.isArray(participants) && participants.length === 2 &&
                    participants.every(p => typeof p === 'string' && p)) {
                    await saveDmParticipants(env, conversationId, participants);
                    return participants;
                }
            } catch {
                continue;
            }
        }
        cursor = page.list_complete ? null : page.cursor;
    } while (cursor);

    return null;
}

export function dmParticipantIndex(participants) {
    return new Set((participants || []).map(p => String(p).toLowerCase()));
}

export function isDmParticipant(participants, userId) {
    if (typeof userId !== 'string' || !userId) return false;
    return dmParticipantIndex(participants).has(userId.toLowerCase());
}

export function canonicalDmPeer(participants, userId) {
    if (!Array.isArray(participants) || typeof userId !== 'string') return null;
    const needle = userId.toLowerCase();
    return participants.find(p => typeof p === 'string' && p.toLowerCase() !== needle) || null;
}

export function authResponse(status, payload, corsHeaders = {}) {
    return new Response(JSON.stringify(payload), {
        status,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
}
