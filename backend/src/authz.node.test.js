/**
 * Tier 1 authorization regressions — plain Node built-in test runner.
 * Run: node --test backend/src/authz.node.test.js
 *
 * Uses in-memory KV / SQLite / WebSocketPair stubs so no Cloudflare vitest
 * pool is required.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import worker, { DirectMessage, ChatRoom } from './index.js';

// ---------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------

function createKv() {
    const store = new Map();
    return {
        store,
        async get(key) {
            return store.has(key) ? store.get(key) : null;
        },
        async put(key, value) {
            store.set(key, String(value));
        },
        async delete(key) {
            store.delete(key);
        },
        async list({ prefix = '', limit = 100, cursor } = {}) {
            const names = [...store.keys()].filter(name => name.startsWith(prefix)).sort();
            const start = cursor ? Number(cursor) : 0;
            const slice = names.slice(start, start + limit);
            return {
                keys: slice.map(name => ({ name })),
                cursor: String(start + slice.length),
                list_complete: start + slice.length >= names.length,
            };
        },
    };
}

function createSql() {
    const tables = {
        messages: [],
        encrypted_messages: [],
        participant_keys: [],
    };

    return {
        tables,
        exec(query, ...params) {
            const q = query.trim().replace(/\s+/g, ' ');
            if (/^CREATE /i.test(q)) return [];

            const insert = q.match(
                /^INSERT OR REPLACE INTO (\w+)\s*\(([^)]+)\)\s*VALUES\s*\(([^)]+)\)$/i,
            );
            if (insert) {
                const [, table, colsStr] = insert;
                const cols = colsStr.split(',').map(c => c.trim());
                const row = {};
                cols.forEach((col, i) => { row[col] = params[i]; });
                const rows = tables[table] || (tables[table] = []);
                const pk = table === 'participant_keys' ? 'userId' : 'id';
                const existing = rows.findIndex(r => r[pk] === row[pk]);
                if (existing >= 0) rows[existing] = row;
                else rows.push(row);
                return [];
            }

            const select = q.match(
                /^SELECT (.+?) FROM (\w+)(?: WHERE (.+?))?(?: ORDER BY (.+?))?(?: LIMIT (\d+))?$/i,
            );
            if (!select) throw new Error(`Unsupported SQL in stub: ${q}`);

            const [, colsStr, table, whereStr, orderStr, limitStr] = select;
            const args = [...params];
            let rows = [...(tables[table] || [])];

            if (whereStr) {
                for (const clause of whereStr.split(/\s+AND\s+/i)) {
                    const cond = clause.trim().match(/^(\w+)\s*(=|!=|>|<)\s*\?$/);
                    if (!cond) throw new Error(`Unsupported WHERE in stub: ${clause}`);
                    const [, col, op] = cond;
                    const value = args.shift();
                    rows = rows.filter(row => {
                        if (op === '=') return row[col] === value;
                        if (op === '!=') return row[col] !== value;
                        if (op === '>') return row[col] > value;
                        if (op === '<') return row[col] < value;
                        return false;
                    });
                }
            }

            if (orderStr) {
                const order = orderStr.trim().match(/^(\w+)\s+(ASC|DESC)$/i);
                if (order) {
                    const [, col, dir] = order;
                    const sign = /desc/i.test(dir) ? -1 : 1;
                    rows.sort((a, b) => (a[col] - b[col]) * sign);
                }
            }
            if (limitStr) rows = rows.slice(0, Number(limitStr));

            const columns = colsStr.split(',').map(c => c.trim());
            return rows.map(row => {
                const out = {};
                for (const col of columns) {
                    if (/^COUNT\(\*\)/i.test(col)) out.count = rows.length;
                    else out[col] = row[col];
                }
                return out;
            });
        },
    };
}

function createDoState(id = 'do-stub') {
    const sql = createSql();
    const sockets = [];
    return {
        id: { toString: () => id },
        storage: { sql },
        blockConcurrencyWhile(fn) { return fn(); },
        acceptWebSocket(ws) { sockets.push(ws); },
        getWebSockets() { return sockets; },
    };
}

class FakeSocket {
    constructor() {
        this.attachment = null;
        this.frames = [];
        this.closed = null;
        this.peer = null;
    }
    serializeAttachment(value) { this.attachment = value; }
    deserializeAttachment() { return this.attachment; }
    send(frame) {
        try {
            this.frames.push(typeof frame === 'string' ? JSON.parse(frame) : frame);
        } catch {
            this.frames.push(frame);
        }
    }
    close(code, reason) { this.closed = { code, reason }; }
    framesOfType(type) { return this.frames.filter(f => f && f.type === type); }
}

if (!globalThis.WebSocketPair) {
    globalThis.WebSocketPair = function WebSocketPair() {
        const client = new FakeSocket();
        const server = new FakeSocket();
        client.peer = server;
        server.peer = client;
        return { 0: client, 1: server };
    };
}

// Cloudflare Workers accepts status 101 with `webSocket`; Node's Fetch
// Response rejects anything outside 200..599.
const NativeResponse = globalThis.Response;
class WorkersCompatResponse extends NativeResponse {
    constructor(body, init = {}) {
        if (init && init.status === 101 && init.webSocket) {
            super(body, { ...init, status: 200 });
            Object.defineProperty(this, 'status', { value: 101 });
            Object.defineProperty(this, 'webSocket', { value: init.webSocket });
        } else {
            super(body, init);
        }
    }
}
globalThis.Response = WorkersCompatResponse;

const pushCalls = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.includes('exp.host')) {
        pushCalls.push({ url, body: JSON.parse(init?.body || '{}') });
        return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return originalFetch(input, init);
};

after(() => {
    globalThis.Response = NativeResponse;
    globalThis.fetch = originalFetch;
});

function createEnv() {
    const kv = createKv();
    const rooms = new Map();
    const dms = new Map();
    const env = {
        ROOMS_KV: kv,
        ROOM_AUTH_SECRET: '0123456789abcdef0123456789abcdef',
        CHAT_ROOMS: {
            idFromName: name => ({ toString: () => name }),
            get: id => {
                const key = id.toString();
                if (!rooms.has(key)) rooms.set(key, new ChatRoom(createDoState(key), env));
                return rooms.get(key);
            },
        },
        DIRECT_MESSAGES: {
            idFromName: name => ({ toString: () => name }),
            get: id => {
                const key = id.toString();
                if (!dms.has(key)) dms.set(key, new DirectMessage(createDoState(key), env));
                return dms.get(key);
            },
        },
    };
    return env;
}

function callWorker(env, path, { method = 'GET', body, headers = {} } = {}) {
    const request = new Request(`http://example.com${path}`, {
        method,
        headers: body ? { 'Content-Type': 'application/json', ...headers } : headers,
        body: body ? JSON.stringify(body) : undefined,
    });
    return worker.fetch(request, env, {});
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));
const json = async response => ({ status: response.status, data: await response.json() });

async function registerUser(env, username, deviceId) {
    const response = await callWorker(env, '/api/auth/register', {
        method: 'POST',
        body: { username, password: 'password123', deviceId },
    });
    assert.equal(response.status, 200);
    const { user } = await response.json();
    return user;
}

async function createRoom(env, payload) {
    const response = await callWorker(env, '/api/room/create', { method: 'POST', body: payload });
    assert.equal(response.status, 200);
    const { room } = await response.json();
    return room;
}

async function getRoomTicket(env, roomId, body = {}) {
    return callWorker(env, `/api/room/${roomId}/ticket`, { method: 'POST', body });
}

// ---------------------------------------------------------------------------
// Device binding
// ---------------------------------------------------------------------------

test('device binding: forged delete/webpush/update-push-token -> 403, canonical -> 200', async () => {
    const env = createEnv();
    const user = await registerUser(env, 'alice', 'dev-alice');
    assert.ok(user.userId);

    const forgedDelete = await json(await callWorker(env, '/api/auth/delete', {
        method: 'POST', body: { userId: user.userId, deviceId: 'forged-device' },
    }));
    assert.equal(forgedDelete.status, 403);
    assert.ok(env.ROOMS_KV.store.has(`user:id:${user.userId}`));

    const forgedWebPush = await json(await callWorker(env, '/api/auth/webpush', {
        method: 'POST', body: { userId: user.userId, deviceId: 'forged-device', action: 'remove' },
    }));
    assert.equal(forgedWebPush.status, 403);

    const attacker = await registerUser(env, 'mallory', 'dev-mallory');
    const forgedPushToken = await json(await callWorker(env, '/api/auth/update-push-token', {
        method: 'POST',
        body: {
            userId: user.userId,
            deviceId: attacker.deviceId,
            expoPushToken: 'ExponentPushToken[forged]',
        },
    }));
    assert.equal(forgedPushToken.status, 403);
    assert.equal(
        JSON.parse(env.ROOMS_KV.store.get(`user:id:${user.userId}`)).expoPushToken,
        null,
    );

    // Reinstall recovery: adopting an unclaimed deviceId is allowed for
    // deployed mobile clients until Tier 2 session tokens land.
    const reinstall = await json(await callWorker(env, '/api/auth/update-push-token', {
        method: 'POST',
        body: {
            userId: user.userId,
            deviceId: 'dev-alice-reinstall',
            expoPushToken: 'ExponentPushToken[reinstall]',
        },
    }));
    assert.equal(reinstall.status, 200);
    assert.equal(env.ROOMS_KV.store.has('user:device:dev-alice'), false);

    const canonicalPushToken = await json(await callWorker(env, '/api/auth/update-push-token', {
        method: 'POST',
        body: {
            userId: user.userId,
            deviceId: 'dev-alice-reinstall',
            expoPushToken: 'ExponentPushToken[real]',
        },
    }));
    assert.equal(canonicalPushToken.status, 200);
    assert.equal(
        JSON.parse(env.ROOMS_KV.store.get(`user:id:${user.userId}`)).expoPushToken,
        'ExponentPushToken[real]',
    );

    const canonicalWebPush = await json(await callWorker(env, '/api/auth/webpush', {
        method: 'POST', body: { userId: user.userId, deviceId: 'dev-alice-reinstall', action: 'remove' },
    }));
    assert.equal(canonicalWebPush.status, 200);

    const canonicalDelete = await json(await callWorker(env, '/api/auth/delete', {
        method: 'POST', body: { userId: user.userId, deviceId: 'dev-alice-reinstall' },
    }));
    assert.equal(canonicalDelete.status, 200);
    assert.equal(env.ROOMS_KV.store.has(`user:id:${user.userId}`), false);
});

// ---------------------------------------------------------------------------
// Password / private rooms and tickets
// ---------------------------------------------------------------------------

test('password room: stores passwordHash, ticket gates /info, public room unchanged', async () => {
    const env = createEnv();
    const owner = await registerUser(env, 'alice', 'dev-alice');
    const room = await createRoom(env, {
        name: 'Vault',
        isPrivate: true,
        password: 'hunter2',
        owner: 'alice#0001',
        ownerUserId: owner.userId,
        userId: owner.userId,
        deviceId: owner.deviceId,
    });
    assert.equal(room.hasPassword, true);
    assert.equal('password' in room, false);
    assert.equal('passwordHash' in room, false);

    const authRecord = JSON.parse(env.ROOMS_KV.store.get(`roomauth:${room.id}`));
    assert.equal(typeof authRecord.passwordHash, 'string');
    assert.ok(authRecord.passwordHash.startsWith('pbkdf2$'));
    assert.equal(authRecord.passwordHash.includes('hunter2'), false);

    const wrongPassword = await json(await getRoomTicket(env, room.id, { password: 'wrong' }));
    assert.equal(wrongPassword.status, 401);
    assert.equal(wrongPassword.data.ticket, undefined);

    const correctPassword = await json(await getRoomTicket(env, room.id, { password: 'hunter2' }));
    assert.equal(correctPassword.status, 200);
    assert.equal(typeof correctPassword.data.ticket, 'string');
    const ticket = correctPassword.data.ticket;

    const infoNoTicket = await json(await callWorker(env, `/api/room/${room.id}/info`));
    assert.equal(infoNoTicket.status, 401);

    const infoWithTicket = await json(await callWorker(
        env,
        `/api/room/${room.id}/info?ticket=${encodeURIComponent(ticket)}`,
    ));
    assert.equal(infoWithTicket.status, 200);
    assert.equal(typeof infoWithTicket.data.totalMessages, 'number');

    const infoHeaderTicket = await json(await callWorker(env, `/api/room/${room.id}/info`, {
        headers: { 'X-Room-Ticket': ticket },
    }));
    assert.equal(infoHeaderTicket.status, 200);

    const publicRoom = await createRoom(env, { name: 'Lobby' });
    const publicAuth = JSON.parse(env.ROOMS_KV.store.get(`roomauth:${publicRoom.id}`));
    assert.equal(publicAuth.passwordHash, null);
    const publicInfo = await json(await callWorker(env, `/api/room/${publicRoom.id}/info`));
    assert.equal(publicInfo.status, 200);

    // Deployed clients do not send owner credentials: their rooms keep legacy
    // reachability until the Tier 2 client contract lands (no regressions).
    const legacyRoom = await createRoom(env, {
        name: 'Legacy Private', isPrivate: true, password: 'legacy', owner: 'alice#0001',
    });
    const legacyAuth = JSON.parse(env.ROOMS_KV.store.get(`roomauth:${legacyRoom.id}`));
    assert.equal(legacyAuth.enforce, false);
    const legacyInfo = await json(await callWorker(env, `/api/room/${legacyRoom.id}/info`));
    assert.equal(legacyInfo.status, 200);
});

// ---------------------------------------------------------------------------
// DirectMessage authorization
// ---------------------------------------------------------------------------

test('DM: canonical participants, no outsider history, peer key only, recipient forged rejected', async () => {
    const env = createEnv();
    for (const [id, username] of [['alice', 'Alice#0001'], ['bob', 'Bob#0002'], ['eve', 'Eve#0003']]) {
        env.ROOMS_KV.store.set(`user:id:${id}`, JSON.stringify({
            userId: id, username, discriminator: username.split('#')[1],
            fullUsername: username, deviceId: `dev-${id}`, expoPushToken: null, publicKey: null,
        }));
    }

    const start = await json(await callWorker(env, '/api/dm/start', {
        method: 'POST', body: { userId: 'alice', recipientId: 'bob' },
    }));
    assert.equal(start.status, 200);
    const conversationId = start.data.conversationId;
    const canonical = JSON.parse(env.ROOMS_KV.store.get(`dm:participants:${conversationId}`));
    assert.deepEqual(canonical.participants, ['alice', 'bob']);

    const dm = new DirectMessage(createDoState(conversationId), env);
    dm.sql.exec(`
        INSERT OR REPLACE INTO encrypted_messages
        (id, senderId, recipientId, encryptedContent, iv, senderPublicKey, timestamp)
        VALUES (?, ?, ?, ?, ?, ?, ?)
    `, 'msg-seed', 'bob', 'alice', 'ciphertext', 'iv', 'pk-bob', 1000);
    dm.initDB(); // recargar caché de mensajes recientes tras sembrar la BD de prueba

    // HTTP endpoints reject outsiders before touching history/info/keys.
    const outsiderHistory = await json(await dm.fetch(new Request(
        `http://example.com/api/dm/${conversationId}/messages?userId=mallory`,
    )));
    assert.equal(outsiderHistory.status, 403);
    assert.equal(outsiderHistory.data.error, 'Forbidden');

    const outsiderInfo = await json(await dm.fetch(new Request(
        `http://example.com/api/dm/${conversationId}/info?userId=mallory`,
    )));
    assert.equal(outsiderInfo.status, 403);

    const outsiderKeyExchange = await json(await dm.fetch(new Request(
        `http://example.com/api/dm/${conversationId}/key-exchange`,
        {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ userId: 'mallory', publicKey: 'pk-mallory' }),
        },
    )));
    assert.equal(outsiderKeyExchange.status, 403);

    const allowedHistory = await json(await dm.fetch(new Request(
        `http://example.com/api/dm/${conversationId}/messages?userId=alice`,
    )));
    assert.equal(allowedHistory.status, 200);
    assert.equal(allowedHistory.data.messages[0].id, 'msg-seed');

    // WebSocket upgrade emits no history/frames before an authorized join.
    const upgrade = await dm.fetch(new Request(`http://example.com/api/dm/${conversationId}`, {
        headers: { Upgrade: 'websocket' },
    }));
    assert.equal(upgrade.status, 101);
    const outsiderSocket = upgrade.webSocket.peer;
    assert.equal(outsiderSocket.frames.length, 0);
    assert.equal(outsiderSocket.deserializeAttachment().userId, null);

    await dm.webSocketMessage(outsiderSocket, JSON.stringify({
        type: 'join', userId: 'mallory', username: 'Mallory',
    }));
    assert.equal(outsiderSocket.framesOfType('error')[0]?.code, 'FORBIDDEN');
    assert.equal(outsiderSocket.closed?.code, 4403);
    assert.equal(outsiderSocket.framesOfType('history').length, 0);
    assert.equal(outsiderSocket.deserializeAttachment().userId, null);
    assert.equal(dm.participants.size, 0);

    // Authorized join receives history only on its own socket.
    const aliceUpgrade = await dm.fetch(new Request(`http://example.com/api/dm/${conversationId}`, {
        headers: { Upgrade: 'websocket' },
    }));
    const aliceSocket = aliceUpgrade.webSocket.peer;
    await dm.webSocketMessage(aliceSocket, JSON.stringify({
        type: 'join', userId: 'alice', username: 'Alice#0001', publicKey: 'pk-alice',
    }));
    assert.equal(aliceSocket.deserializeAttachment().userId, 'alice');
    assert.ok(dm.participants.has('alice'));
    assert.equal(aliceSocket.framesOfType('history').length, 1);
    assert.equal(aliceSocket.framesOfType('history')[0].messages[0].id, 'msg-seed');

    // HTTP key exchange returns only the canonical peer's public key.
    dm.sql.exec(`
        INSERT OR REPLACE INTO participant_keys (userId, username, publicKey, lastSeen)
        VALUES (?, ?, ?, ?)
    `, 'bob', 'Bob#0002', 'pk-bob', 2000);
    dm.sql.exec(`
        INSERT OR REPLACE INTO participant_keys (userId, username, publicKey, lastSeen)
        VALUES (?, ?, ?, ?)
    `, 'eve', 'Eve#0003', 'pk-eve', 2000);

    const keyExchange = await json(await dm.fetch(new Request(
        `http://example.com/api/dm/${conversationId}/key-exchange`,
        {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ userId: 'alice', username: 'Alice#0001', publicKey: 'pk-alice-2' }),
        },
    )));
    assert.equal(keyExchange.status, 200);
    assert.equal(keyExchange.data.recipientPublicKey, 'pk-bob');

    // Forged recipientId in encrypted_message is rejected and not persisted.
    const before = dm.sql.exec('SELECT id FROM encrypted_messages').length;
    await dm.webSocketMessage(aliceSocket, JSON.stringify({
        type: 'encrypted_message',
        recipientId: 'eve',
        encryptedContent: 'forged-cipher',
        iv: 'forged-iv',
    }));
    assert.equal(aliceSocket.framesOfType('error').at(-1)?.code, 'FORBIDDEN');
    assert.equal(aliceSocket.closed?.code, 4403);
    assert.equal(dm.sql.exec('SELECT id FROM encrypted_messages').length, before);

    // Legitimate message derives canonical recipient server-side.
    const bobUpgrade = await dm.fetch(new Request(`http://example.com/api/dm/${conversationId}`, {
        headers: { Upgrade: 'websocket' },
    }));
    const bobSocket = bobUpgrade.webSocket.peer;
    await dm.webSocketMessage(bobSocket, JSON.stringify({
        type: 'join', userId: 'bob', username: 'Bob#0002', publicKey: 'pk-bob',
    }));
    await dm.webSocketMessage(aliceSocket, JSON.stringify({
        type: 'encrypted_message',
        encryptedContent: 'legit-cipher',
        iv: 'legit-iv',
    }));
    const rows = dm.sql.exec('SELECT id, senderId, recipientId, encryptedContent FROM encrypted_messages');
    const legit = [...rows].find(r => r.encryptedContent === 'legit-cipher');
    assert.equal(legit.recipientId, 'bob');
    assert.equal(legit.senderId, 'alice');
    assert.ok(bobSocket.framesOfType('encrypted_message').some(f => f.id === legit.id));

    // Outsiders cannot receive broadcasts or trigger pushes.
    await flush();
    assert.equal(outsiderSocket.framesOfType('encrypted_message').length, 0);
    const pushBefore = pushCalls.length;
    await dm.sendPushNotificationToUser('eve', 'alice', conversationId, 'New encrypted message');
    assert.equal(pushCalls.length, pushBefore);
    assert.equal(env.ROOMS_KV.store.has('dm:conversation:eve:' + conversationId), false);
});

test('DM: legacy conversation without dm:participants migrates from dm:conversation metadata', async () => {
    const env = createEnv();
    const conversationId = 'dm_legacy_v2';
    for (const [id, username] of [['alice', 'Alice#0001'], ['bob', 'Bob#0002']]) {
        env.ROOMS_KV.store.set(`user:id:${id}`, JSON.stringify({
            userId: id, username, discriminator: username.split('#')[1],
            fullUsername: username, deviceId: `dev-${id}`, expoPushToken: null, publicKey: null,
        }));
        env.ROOMS_KV.store.set(`dm:conversation:${id}:${conversationId}`, JSON.stringify({
            conversationId, participants: ['alice', 'bob'].sort(), createdAt: 1000, lastMessage: null,
        }));
    }
    assert.equal(env.ROOMS_KV.store.has(`dm:participants:${conversationId}`), false);

    const dm = new DirectMessage(createDoState(conversationId), env);
    dm.sql.exec(`
        INSERT OR REPLACE INTO encrypted_messages
        (id, senderId, recipientId, encryptedContent, iv, senderPublicKey, timestamp)
        VALUES (?, ?, ?, ?, ?, ?, ?)
    `, 'legacy-msg', 'bob', 'alice', 'ciphertext', 'iv', 'pk-bob', 1000);
    dm.initDB();

    const outsider = await json(await dm.fetch(new Request(
        `http://example.com/api/dm/${conversationId}/messages?userId=mallory`,
    )));
    assert.equal(outsider.status, 403);

    const legacyHistory = await json(await dm.fetch(new Request(
        `http://example.com/api/dm/${conversationId}/messages?userId=alice`,
    )));
    assert.equal(legacyHistory.status, 200);
    assert.equal(legacyHistory.data.messages[0].id, 'legacy-msg');
    const migrated = JSON.parse(env.ROOMS_KV.store.get(`dm:participants:${conversationId}`));
    assert.deepEqual(new Set(migrated.participants), new Set(['alice', 'bob']));
});

// ---------------------------------------------------------------------------
// ChatRoom authorization
// ---------------------------------------------------------------------------

test('ChatRoom: protected room denies WS/HTTP without ticket, no pre-join history/user_list', async () => {
    const env = createEnv();
    const owner = await registerUser(env, 'alice', 'dev-alice');
    const room = await createRoom(env, {
        name: 'Secret Room', isPrivate: true, password: 'room-secret', owner: 'alice#0001',
        ownerUserId: owner.userId, userId: owner.userId, deviceId: owner.deviceId,
    });
    const ticketResponse = await json(await getRoomTicket(env, room.id, { password: 'room-secret' }));
    assert.equal(ticketResponse.status, 200);
    const ticket = ticketResponse.data.ticket;

    const infoNoTicket = await json(await callWorker(env, `/api/room/${room.id}/info`));
    assert.equal(infoNoTicket.status, 401);

    const wsNoTicket = await callWorker(env, `/api/room/${room.id}`, {
        headers: { Upgrade: 'websocket' },
    });
    assert.equal(wsNoTicket.status, 401);

    const wsWithTicket = await callWorker(
        env,
        `/api/room/${room.id}?ticket=${encodeURIComponent(ticket)}`,
        { headers: { Upgrade: 'websocket' } },
    );
    assert.equal(wsWithTicket.status, 101);
    const serverSocket = wsWithTicket.webSocket.peer;
    assert.equal(serverSocket.frames.length, 0);
    assert.equal(serverSocket.framesOfType('history').length, 0);
    assert.equal(serverSocket.framesOfType('user_list').length, 0);

    const chatRoom = env.CHAT_ROOMS.get(env.CHAT_ROOMS.idFromName(room.id));
    chatRoom.recentMessages.push({
        id: 'room-msg-seed', username: 'Bob#0002', userId: 'bob',
        content: 'secret', type: 'message', timestamp: 1000,
    });
    await chatRoom.webSocketMessage(serverSocket, JSON.stringify({
        type: 'join', username: 'Alice#0001', userId: 'alice',
    }));
    assert.equal(serverSocket.framesOfType('history').length, 1);
    assert.equal(serverSocket.framesOfType('history')[0].messages[0].id, 'room-msg-seed');
    assert.equal(serverSocket.framesOfType('user_list').length, 1);

    // Direct handleWebSocket also emits nothing until join.
    const direct = new ChatRoom(createDoState('direct-room'), env);
    direct.recentMessages.push({
        id: 'direct-seed', username: 'Bob#0002', userId: 'bob',
        content: 'hello', type: 'message', timestamp: 1000,
    });
    const directUpgrade = await direct.handleWebSocket(new Request('http://example.com/api/room/direct-room'));
    assert.equal(directUpgrade.status, 101);
    const directSocket = directUpgrade.webSocket.peer;
    assert.equal(directSocket.frames.length, 0);
    direct.handleJoin(directSocket, { username: 'Alice#0001', userId: 'alice' });
    assert.equal(directSocket.framesOfType('history').length, 1);
    assert.equal(directSocket.framesOfType('user_list').length, 1);

    // Public rooms keep client behavior (join onopen -> history/user_list).
    const publicRoom = await createRoom(env, { name: 'Open Lobby' });
    const publicUpgrade = await callWorker(env, `/api/room/${publicRoom.id}`, {
        headers: { Upgrade: 'websocket' },
    });
    assert.equal(publicUpgrade.status, 101);
    const publicSocket = publicUpgrade.webSocket.peer;
    assert.equal(publicSocket.frames.length, 0);
    const publicDo = env.CHAT_ROOMS.get(env.CHAT_ROOMS.idFromName(publicRoom.id));
    await publicDo.webSocketMessage(publicSocket, JSON.stringify({
        type: 'join', username: 'Alice#0001', userId: 'alice',
    }));
    assert.equal(publicSocket.framesOfType('user_list').length, 1);
});
