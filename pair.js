
const express = require('express');
const fs = require('fs-extra');
const path = require('path');
const pino = require('pino');
const config = require('./config');
const axios = require('axios');
const mongoose = require('mongoose');
const moment = require('moment-timezone');
const NodeCache = require('node-cache');
const util = require('util');

const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    getContentType,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore,
    jidNormalizedUser
} = require('@whiskeysockets/baileys');

const {
    getBuffer,
    getGroupAdmins,
    runtime,
    fetchJson
} = require('./lib/functions');

const { sms } = require('./lib/msg');

const app = express();
const PORT = process.env.PORT || 3000;
const SESSION_BASE_PATH = path.join(__dirname, 'sessions');

require('events').EventEmitter.defaultMaxListeners = 500;

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

const MONGODB_URI = process.env.MONGODB_URI;

if (!MONGODB_URI) {
    console.error('ERROR: MONGODB_URI environment variable is missing!');
}

const SessionSchema = new mongoose.Schema({
    sessionId: { type: String, unique: true },
    data: Object
});

const UserConfigSchema = new mongoose.Schema({
    number: { type: String, unique: true },
    config: Object,
    updatedAt: Date
});

const NewsletterReactSchema = new mongoose.Schema({
    jid: { type: String, unique: true },
    emojis: Array,
    addedAt: Date
});

const Session = mongoose.model('AvanoraSession', SessionSchema);
const UserConfigModel = mongoose.model('UserConfig', UserConfigSchema);
const NewsletterReactModel = mongoose.model('NewsletterReact', NewsletterReactSchema);

let mongoConnected = false;

async function connectMongo() {
    if (!MONGODB_URI) {
        throw new Error('MONGODB_URI is not configured');
    }

    await mongoose.connect(MONGODB_URI);
    mongoConnected = true;
    console.log('MongoDB Connected ✅');
}

async function setUserConfigInMongo(number, conf) {
    try {
        const sanitized = String(number).replace(/\D/g, '');

        await UserConfigModel.findOneAndUpdate(
            { number: sanitized },
            {
                number: sanitized,
                config: conf,
                updatedAt: new Date()
            },
            { upsert: true }
        );
    } catch (error) {
        console.error('User config save error:', error);
    }
}

async function loadUserConfigFromMongo(number) {
    try {
        const sanitized = String(number).replace(/\D/g, '');

        const doc = await UserConfigModel.findOne({
            number: sanitized
        });

        return doc ? doc.config : null;
    } catch (error) {
        console.error('User config load error:', error);
        return null;
    }
}

async function addNewsletterReactConfig(jid, emojis = []) {
    try {
        await NewsletterReactModel.findOneAndUpdate(
            { jid },
            {
                jid,
                emojis,
                addedAt: new Date()
            },
            { upsert: true }
        );
    } catch (error) {
        console.error('Newsletter config error:', error);
    }
}

async function listNewsletterReactsFromMongo() {
    try {
        const docs = await NewsletterReactModel.find({});
        return docs.map(doc => ({
            jid: doc.jid,
            emojis: Array.isArray(doc.emojis) ? doc.emojis : []
        }));
    } catch (error) {
        console.error('Newsletter list error:', error);
        return [];
    }
}

const activeSockets = {};
global.activeSockets = activeSockets;

const keepAliveTimers = {};
const reconnectTimers = {};
const saveDebounceTimers = {};
const fileCache = {};
const pairingRequests = new Set();

const logger = pino({ level: 'silent' });

function cleanupSession(sessionId) {
    if (keepAliveTimers[sessionId]) {
        clearInterval(keepAliveTimers[sessionId]);
        delete keepAliveTimers[sessionId];
    }

    if (reconnectTimers[sessionId]) {
        clearTimeout(reconnectTimers[sessionId]);
        delete reconnectTimers[sessionId];
    }

    if (saveDebounceTimers[sessionId]) {
        clearTimeout(saveDebounceTimers[sessionId]);
        delete saveDebounceTimers[sessionId];
    }

    const sock = activeSockets[sessionId];

    if (sock) {
        try {
            sock.ev.removeAllListeners();
            sock.ws?.close?.();
        } catch (error) {}

        delete activeSockets[sessionId];
    }
}

async function restoreSession(sessionId, sessionPath) {
    try {
        const session = await Session.findOne({ sessionId });

        if (!session || !session.data) return false;

        await fs.ensureDir(sessionPath);

        for (const [file, content] of Object.entries(session.data)) {
            const filePath = path.join(sessionPath, path.basename(file));
            await fs.writeFile(filePath, content);
        }

        console.log('Session restored:', sessionId);
        return true;
    } catch (error) {
        console.error('Restore session error:', error);
        return false;
    }
}

async function saveSession(sessionId, sessionPath) {
    try {
        if (!mongoConnected) return;
        if (!(await fs.pathExists(sessionPath))) return;

        const files = await fs.readdir(sessionPath);
        const data = {};

        for (const file of files) {
            const fullPath = path.join(sessionPath, file);

            if (!(await fs.stat(fullPath)).isFile()) continue;

            const content = await fs.readFile(fullPath, 'utf8');
            data[file] = content;
        }

        await Session.findOneAndUpdate(
            { sessionId },
            { sessionId, data },
            { upsert: true }
        );

        console.log('Session saved:', sessionId);
    } catch (error) {
        console.error('Session save error:', error);
    }
}

function debouncedSaveSession(sessionId, sessionPath) {
    if (saveDebounceTimers[sessionId]) {
        clearTimeout(saveDebounceTimers[sessionId]);
    }

    saveDebounceTimers[sessionId] = setTimeout(async () => {
        delete saveDebounceTimers[sessionId];
        await saveSession(sessionId, sessionPath);
    }, 2000);
}

async function setupStatusHandlers(socket, sessionNumber) {
    socket.ev.on('messages.upsert', async ({ messages }) => {
        for (const message of messages || []) {
            if (
                !message?.key ||
                message.key.remoteJid !== 'status@broadcast' ||
                !message.key.participant
            ) continue;

            try {
                let emojis = config.REACT_EMOJIS || ['❤️'];
                let autoView = config.AUTO_READ_STATUS;
                let autoReact = config.AUTO_REACT;
                let autoRecording = config.AUTO_RECORDING;

                const userConfig =
                    await loadUserConfigFromMongo(sessionNumber) || {};

                if (Array.isArray(userConfig.REACT_EMOJIS) &&
                    userConfig.REACT_EMOJIS.length) {
                    emojis = userConfig.REACT_EMOJIS;
                }

                if (userConfig.AUTO_VIEW_STATUS !== undefined) {
                    autoView = userConfig.AUTO_VIEW_STATUS;
                }

                if (userConfig.AUTO_LIKE_STATUS !== undefined) {
                    autoReact = userConfig.AUTO_LIKE_STATUS;
                }

                if (userConfig.AUTO_RECORDING !== undefined) {
                    autoRecording = userConfig.AUTO_RECORDING;
                }

                if (autoRecording === true || autoRecording === 'true') {
                    await socket.sendPresenceUpdate(
                        'recording',
                        message.key.remoteJid
                    ).catch(() => {});
                }

                if (autoView === true || autoView === 'true') {
                    await socket.readMessages([message.key]).catch(() => {});
                }

                if (autoReact === true || autoReact === 'true') {
                    const emoji = emojis[
                        Math.floor(Math.random() * emojis.length)
                    ] || '❤️';

                    await socket.sendMessage(
                        message.key.remoteJid,
                        { react: { text: emoji, key: message.key } },
                        {
                            statusJidList: [message.key.participant]
                        }
                    ).catch(() => {});
                }
            } catch (error) {
                console.error('Status handler error:', error);
            }
        }
    });
}

async function setupNewsletterHandlers(socket) {
    const pointers = new Map();

    socket.ev.on('messages.upsert', async ({ messages }) => {
        for (const message of messages || []) {
            if (!message?.key) continue;

            const jid = message.key.remoteJid || '';

            if (!jid.endsWith('@newsletter')) continue;

            try {
                const configs = await listNewsletterReactsFromMongo();
                const selected = configs.find(item => item.jid === jid);

                if (!selected) continue;

                const emojis = selected.emojis.length
                    ? selected.emojis
                    : ['❤️'];

                const index = pointers.get(jid) || 0;
                const emoji = emojis[index % emojis.length];

                pointers.set(jid, (index + 1) % emojis.length);

                await socket.sendMessage(jid, {
                    react: {
                        text: emoji,
                        key: message.key
                    }
                }).catch(() => {});
            } catch (error) {
                console.error('Newsletter handler error:', error);
            }
        }
    });
}

const events = require('./command');

if (!Array.isArray(events.commands)) {
    throw new Error('command.js must export commands array');
}

const commandMap = new Map();

for (const cmd of events.commands) {
    if (cmd.pattern) {
        commandMap.set(String(cmd.pattern).toLowerCase(), cmd);
    }

    if (Array.isArray(cmd.alias)) {
        for (const alias of cmd.alias) {
            commandMap.set(String(alias).toLowerCase(), cmd);
        }
    }
}

const pluginPath = path.join(__dirname, 'plugins');

if (fs.existsSync(pluginPath)) {
    for (const plugin of fs.readdirSync(pluginPath)) {
        if (path.extname(plugin).toLowerCase() === '.js') {
            require(path.join(pluginPath, plugin));
        }
    }
}

console.log('All plugins loaded ⚡');

app.use(express.static(path.join(__dirname, 'public')));

async function Pair(number, res = null) {
    const xnumber = String(number || '').replace(/\D/g, '');

    if (xnumber.length < 8 || xnumber.length > 15) {
        if (res && !res.headersSent) {
            res.status(400).json({
                error: 'Enter a valid phone number with country code.'
            });
        }
        return;
    }

    if (!mongoConnected) {
        if (res && !res.headersSent) {
            res.status(503).json({
                error: 'Database is not connected.'
            });
        }
        return;
    }

    const sessionId = `yasas_${xnumber}`;
    const sessionPath = path.join(SESSION_BASE_PATH, sessionId);

    if (activeSockets[sessionId] || pairingRequests.has(sessionId)) {
        if (res && !res.headersSent) {
            res.status(409).json({
                error: 'Session already active. Please wait.'
            });
        }
        return;
    }

    pairingRequests.add(sessionId);

    try {
        await restoreSession(sessionId, sessionPath);
        await fs.ensureDir(sessionPath);

        const { state, saveCreds } =
            await useMultiFileAuthState(sessionPath);

        const { version } = await fetchLatestBaileysVersion();

        const sock = makeWASocket({
            version,
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(
                    state.keys,
                    logger
                )
            },
            logger,
            browser: ['Ubuntu', 'Chrome', '20.0.04'],
            printQRInTerminal: false,
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 60000,
            keepAliveIntervalMs: 15000,
            emitOwnEvents: true,
            fireInitQueries: true,
            markOnlineOnConnect: false,
            syncFullHistory: false,
            msgRetryCounterCache: new NodeCache()
        });

        activeSockets[sessionId] = sock;

        sock.ev.on('creds.update', async () => {
            try {
                await saveCreds();
                debouncedSaveSession(sessionId, sessionPath);
            } catch (error) {
                console.error('Credentials save error:', error);
            }
        });

        setupStatusHandlers(sock, xnumber);
        setupNewsletterHandlers(sock);

        sock.sendFileUrl = async (
            jid,
            url,
            caption,
            quoted,
            options = {}
        ) => {
            try {
                const response = await axios.get(url, {
                    responseType: 'arraybuffer',
                    timeout: 30000,
                    maxContentLength: 50 * 1024 * 1024
                });

                const buffer = Buffer.from(response.data);
                const mime = String(
                    response.headers['content-type'] || ''
                ).split(';')[0];

                if (mime === 'application/pdf') {
                    return sock.sendMessage(jid, {
                        document: buffer,
                        mimetype: mime,
                        fileName: 'document.pdf',
                        caption,
                        ...options
                    }, { quoted });
                }

                if (mime.startsWith('image/')) {
                    return sock.sendMessage(jid, {
                        image: buffer,
                        caption,
                        ...options
                    }, { quoted });
                }

                if (mime.startsWith('video/')) {
                    return sock.sendMessage(jid, {
                        video: buffer,
                        caption,
                        mimetype: mime,
                        ...options
                    }, { quoted });
                }

                if (mime.startsWith('audio/')) {
                    return sock.sendMessage(jid, {
                        audio: buffer,
                        mimetype: mime,
                        ...options
                    }, { quoted });
                }

                return sock.sendMessage(jid, {
                    document: buffer,
                    mimetype: mime || 'application/octet-stream',
                    fileName: 'file',
                    caption,
                    ...options
                }, { quoted });

            } catch (error) {
                console.error('sendFileUrl error:', error);
                throw error;
            }
        };

        let pairingCode = null;

        if (!state.creds.registered) {
            try {
                await delay(3000);

                pairingCode = await sock.requestPairingCode(xnumber);

                console.log('Pairing Code:', pairingCode);

                if (res && !res.headersSent) {
                    res.json({
                        code: pairingCode
                    });
                }
            } catch (error) {
                console.error('Pairing code error:', error);

                cleanupSession(sessionId);

                if (res && !res.headersSent) {
                    res.status(500).json({
                        error: 'Pairing code generation failed. Check hosting logs and try again.'
                    });
                }

                return;
            }
        } else {
            console.log('Session already registered:', sessionId);

            if (res && !res.headersSent) {
                res.json({
                    error: 'This number is already paired.'
                });
            }
        }

        sock.ev.on('connection.update', async update => {
            const { connection, lastDisconnect } = update;

            if (connection === 'close') {
                const statusCode =
                    lastDisconnect?.error?.output?.statusCode;

                const loggedOut =
                    statusCode === DisconnectReason.loggedOut;

                cleanupSession(sessionId);

                if (loggedOut) {
                    console.log('Logged out:', sessionId);

                    try {
                        await Session.findOneAndDelete({ sessionId });
                        await fs.remove(sessionPath);
                    } catch (error) {
                        console.error('Logout cleanup error:', error);
                    }
                } else {
                    console.log(
                        'Connection closed. Reconnecting:',
                        sessionId
                    );

                    reconnectTimers[sessionId] = setTimeout(() => {
                        Pair(xnumber).catch(console.error);
                    }, 5000);
                }
            }

            if (connection === 'open') {
                console.log('Connected successfully:', sessionId);

                await saveSession(sessionId, sessionPath);

                if (keepAliveTimers[sessionId]) {
                    clearInterval(keepAliveTimers[sessionId]);
                }

                keepAliveTimers[sessionId] = setInterval(async () => {
                    if (!activeSockets[sessionId]) {
                        clearInterval(keepAliveTimers[sessionId]);
                        return;
                    }

                    try {
                        await sock.sendPresenceUpdate(
                            'available',
                            sock.user.id
                        );
                    } catch (error) {}
                }, 30000);

                if (!global.isBotActiveSent) {
                    try {
                        const jid = xnumber + '@s.whatsapp.net';
                        const logoPath = path.join(
                            __dirname,
                            'public',
                            'avanora-logo.jpg'
                        );

                        const activeText =
                            '╭━━━〔 *AVANORA MD* 〕━━━┈⊷\n' +
                            '┃ 🚀 *BOT CONNECTED!*\n' +
                            '╰━━━━━━━━━━━━━━━┈⊷\n\n' +
                            '*Status:* Connected Successfully 🟢\n' +
                            `*Pair Code:* ${pairingCode || 'Already registered'}\n` +
                            '*Version:* 3.0.0\n\n' +
                            '_AVANORA MD is now active!_';

                        if (await fs.pathExists(logoPath)) {
                            await sock.sendMessage(jid, {
                                image: await fs.readFile(logoPath),
                                caption: activeText
                            });
                        } else {
                            await sock.sendMessage(jid, {
                                text: activeText
                            });
                        }

                        global.isBotActiveSent = true;
                    } catch (error) {
                        console.error('Active message error:', error);
                    }
                }
            }
        });

        sock.ev.on('messages.upsert', async ({ messages }) => {
            for (const originalMsg of messages || []) {
                try {
                    if (!originalMsg?.message) continue;

                    if (
                        originalMsg.key.remoteJid === 'status@broadcast' ||
                        originalMsg.key.remoteJid?.endsWith('@newsletter')
                    ) continue;

                    const msg = originalMsg;
                    const from = msg.key.remoteJid;

                    const type = getContentType(msg.message);

                    if (type === 'ephemeralMessage') {
                        msg.message = msg.message.ephemeralMessage.message;
                    }

                    if (type === 'viewOnceMessageV2') {
                        msg.message = msg.message.viewOnceMessageV2.message;
                    }

                    const m = sms(sock, msg);
                    const isGroup = from.endsWith('@g.us');

                    const botNumber = sock.user.id.split(':')[0];
                    const botNumber2 = jidNormalizedUser(sock.user.id);

                    const nowsender = msg.key.fromMe
                        ? botNumber + '@s.whatsapp.net'
                        : (msg.key.participant || from);

                    const senderNumber = nowsender.split('@')[0];
                    const pushname = msg.pushName || 'User';

                    const ownerNumber = String(
                        config.OWNER_NUMBER || ''
                    ).replace(/\D/g, '');

                    const isMe = botNumber === senderNumber;

                    const isOwner =
                        isMe ||
                        ownerNumber === senderNumber ||
                        xnumber === senderNumber;

                    const quoted =
                        msg.message?.extendedTextMessage
                            ?.contextInfo?.quotedMessage || [];

                    const body =
                        msg.message.conversation ||
                        msg.message.extendedTextMessage?.text ||
                        msg.message.imageMessage?.caption ||
                        msg.message.videoMessage?.caption ||
                        msg.message.buttonsResponseMessage?.selectedButtonId ||
                        msg.message.listResponseMessage?.singleSelectReply?.selectedRowId ||
                        msg.message.templateButtonReplyMessage?.selectedId ||
                        msg.message.interactiveResponseMessage
                            ?.nativeFlowResponseMessage?.paramsJson ||
                        '';

                    if (!body || typeof body !== 'string') continue;

                    const prefix = config.PREFIX || '.';
                    const isCmd = body.startsWith(prefix);

                    const msgText = body;

                    const command = isCmd
                        ? msgText.slice(prefix.length)
                            .trim().split(/\s+/)[0].toLowerCase()
                        : '';

                    const args = isCmd
                        ? msgText.trim().split(/\s+/).slice(1)
                        : [];

                    const q = args.join(' ');

                    const groupMetadata = isGroup
                        ? await sock.groupMetadata(from).catch(() => null)
                        : null;

                    const groupName = groupMetadata?.subject || '';

                    const participants = groupMetadata?.participants || [];

                    const groupAdmins = isGroup
                        ? getGroupAdmins(participants)
                        : [];

                    const isBotAdmins = groupAdmins.includes(botNumber2);
                    const isAdmins = groupAdmins.includes(nowsender);

                    const isSudo = false;
                    const isPre = false;

                    const reply = async (text, options = {}) => {
                        return sock.sendMessage(
                            from,
                            {
                                text: String(text),
                                ...options
                            },
                            { quoted: msg }
                        );
                    };

                    const sessionConfig =
                        await loadUserConfigFromMongo(xnumber) || config;

                    if (!isOwner && isCmd) {
                        const workType =
                            sessionConfig.WORK_TYPE ||
                            config.WORK_TYPE ||
                            'public';

                        if (workType === 'private') continue;
                        if (isGroup && workType === 'inbox') continue;
                        if (!isGroup && workType === 'groups') continue;
                    }

                    if (
                        sessionConfig.ANTI_BOT === true ||
                        sessionConfig.ANTI_BOT === 'true'
                    ) {
                        if (
                            isGroup &&
                            !isOwner &&
                            !isAdmins &&
                            msg.key.id.startsWith('BAE5') &&
                            senderNumber !== botNumber
                        ) {
                            await reply(
                                `🤖 Bot detected! Kicked @${senderNumber}`,
                                { mentions: [nowsender] }
                            );

                            await sock.groupParticipantsUpdate(
                                from,
                                [nowsender],
                                'remove'
                            ).catch(() => {});
                        }
                    }

                    if (
                        (sessionConfig.ANTI_BAD === true ||
                        sessionConfig.ANTI_BAD === 'true') &&
                        !isAdmins &&
                        !isOwner
                    ) {
                        try {
                            const badWords = await fetchJson(
                                'https://devil-tech-md-data-base.pages.dev/bad_word.json'
                            );

                            const lowerBody = body.toLowerCase();

                            const found = Object.values(badWords || {})
                                .some(word =>
                                    typeof word === 'string' &&
                                    lowerBody.includes(word.toLowerCase())
                                );

                            if (found && isGroup && !msg.key.fromMe) {
                                await sock.sendMessage(from, {
                                    delete: msg.key
                                }).catch(() => {});

                                await reply('*Bad word detected!*');

                                if (isBotAdmins) {
                                    await sock.groupParticipantsUpdate(
                                        from,
                                        [nowsender],
                                        'remove'
                                    ).catch(() => {});
                                }

                                continue;
                            }
                        } catch (error) {
                            console.error('Anti bad error:', error);
                        }
                    }

                    if (
                        (sessionConfig.ANTI_LINK === true ||
                        sessionConfig.ANTI_LINK === 'true') &&
                        isGroup &&
                        body.includes('chat.whatsapp.com') &&
                        isBotAdmins &&
                        !isOwner &&
                        !isAdmins
                    ) {
                        await sock.sendMessage(from, {
                            delete: msg.key
                        }).catch(() => {});

                        await reply('*「 ⚠️ LINK DELETED ⚠️ 」*');
                    }

                    if (
                        sessionConfig.AUTO_TYPING === true ||
                        sessionConfig.AUTO_TYPING === 'true'
                    ) {
                        await sock.sendPresenceUpdate(
                            'composing',
                            from
                        ).catch(() => {});
                    }

                    if (
                        sessionConfig.AUTO_RECORDING === true ||
                        sessionConfig.AUTO_RECORDING === 'true'
                    ) {
                        await sock.sendPresenceUpdate(
                            'recording',
                            from
                        ).catch(() => {});
                    }

                    if (
                        sessionConfig.ALWAYS_OFFLINE === true ||
                        sessionConfig.ALWAYS_OFFLINE === 'true'
                    ) {
                        await sock.sendPresenceUpdate('unavailable').catch(() => {});
                    }

                    if (
                        sessionConfig.ALWAYS_ONLINE === true ||
                        sessionConfig.ALWAYS_ONLINE === 'true'
                    ) {
                        await sock.sendPresenceUpdate('available').catch(() => {});
                    }

                    if (
                        sessionConfig.AUTO_BIO === true ||
                        sessionConfig.AUTO_BIO === 'true'
                    ) {
                        const uptime = runtime
                            ? runtime(process.uptime())
                            : process.uptime();

                        await sock.updateProfileStatus(
                            `AVANORA MD ACTIVE 🚀 | ${uptime}`
                        ).catch(() => {});
                    }

                    if (
                        sessionConfig.READ_CMD_ONLY === true ||
                        sessionConfig.READ_CMD_ONLY === 'true'
                    ) {
                        if (isCmd) {
                            await sock.readMessages([msg.key]).catch(() => {});
                        }
                    } else if (
                        sessionConfig.AUTO_READ === true ||
                        sessionConfig.AUTO_READ === 'true'
                    ) {
                        await sock.readMessages([msg.key]).catch(() => {});
                    }

                    const isReact = Boolean(m.message?.reactionMessage);

                    if (!isReact && !isMe) {
                        const autoReact =
                            sessionConfig.AUTO_REACT === true ||
                            sessionConfig.AUTO_REACT === 'true';

                        if (autoReact) {
                            const emojis =
                                Array.isArray(sessionConfig.REACT_EMOJIS) &&
                                sessionConfig.REACT_EMOJIS.length
                                    ? sessionConfig.REACT_EMOJIS
                                    : ['❤️', '🔥', '👍'];

                            const emoji = emojis[
                                Math.floor(Math.random() * emojis.length)
                            ];

                            await sock.sendMessage(from, {
                                react: {
                                    text: emoji,
                                    key: msg.key
                                }
                            }).catch(() => {});
                        }
                    }

                    const cmd = commandMap.get(command);

                    if (isCmd && cmd) {
                        if (cmd.react) {
                            await sock.sendMessage(from, {
                                react: {
                                    text: cmd.react,
                                    key: msg.key
                                }
                            }).catch(() => {});
                        }

                        try {
                            await cmd.function(sock, msg, m, {
                                from,
                                prefix,
                                isSudo,
                                quoted,
                                body,
                                isCmd,
                                isPre,
                                command,
                                args,
                                q,
                                isGroup,
                                sender: nowsender,
                                senderNumber,
                                botNumber2,
                                botNumber,
                                pushname,
                                isMe,
                                isOwner,
                                groupMetadata,
                                groupName,
                                participants,
                                groupAdmins,
                                isBotAdmins,
                                isAdmins,
                                reply
                            });
                        } catch (error) {
                            console.error('[PLUGIN ERROR]', error);
                        }
                    }

                    for (const eventCmd of events.commands) {
                        try {
                            const eventContext = {
                                from,
                                prefix,
                                quoted,
                                body,
                                isSudo,
                                isCmd,
                                command,
                                args,
                                q,
                                isPre,
                                isGroup,
                                sender: nowsender,
                                senderNumber,
                                botNumber2,
                                botNumber,
                                pushname,
                                isMe,
                                isOwner,
                                groupMetadata,
                                groupName,
                                participants,
                                groupAdmins,
                                isBotAdmins,
                                isAdmins,
                                reply
                            };

                            if (eventCmd.on === 'body') {
                                await eventCmd.function(
                                    sock, msg, m, eventContext
                                );
                            } else if (eventCmd.on === 'text' && q) {
                                await eventCmd.function(
                                    sock, msg, m, eventContext
                                );
                            } else if (
                                ['image', 'photo'].includes(eventCmd.on) &&
                                type === 'imageMessage'
                            ) {
                                await eventCmd.function(
                                    sock, msg, m, eventContext
                                );
                            } else if (
                                eventCmd.on === 'sticker' &&
                                type === 'stickerMessage'
                            ) {
                                await eventCmd.function(
                                    sock, msg, m, eventContext
                                );
                            }
                        } catch (error) {
                            console.error('[EVENT ERROR]', error);
                        }
                    }

                    if (command === 'jid') {
                        await reply(from);
                    }

                    if (command === 'ev' && isOwner) {
                        try {
                            const result = await eval(q);
                            await reply(util.format(result));
                        } catch (error) {
                            await reply(util.format(error));
                        }
                    }

                } catch (error) {
                    console.error('[MESSAGE HANDLER ERROR]', error);
                }
            }
        });

        return sock;

    } catch (error) {
        console.error('Pair Error:', error);

        cleanupSession(sessionId);

        if (res && !res.headersSent) {
            res.status(500).json({
                error: 'Pair failed: ' + error.message
            });
        }

        return null;

    } finally {
        pairingRequests.delete(sessionId);
    }
}

async function restoreAllSessions() {
    try {
        const sessions = await Session.find({
            sessionId: /^yasas_/
        });

        console.log(`Restoring ${sessions.length} session(s)...`);

        for (const session of sessions) {
            const number = session.sessionId.replace(/^yasas_/, '');

            if (!number) continue;

            await Pair(number).catch(error => {
                console.error('Restore failed:', error);
            });

            await delay(1000);
        }
    } catch (error) {
        console.error('Restore all sessions error:', error);
    }
}

app.get('/pair', async (req, res) => {
    const number = String(req.query.number || '').trim();

    if (!number) {
        return res.status(400).json({
            error: 'Number required'
        });
    }

    try {
        await Pair(number, res);
    } catch (error) {
        console.error('Pair route error:', error);

        if (!res.headersSent) {
            res.status(500).json({
                error: 'Internal server error'
            });
        }
    }
});

app.get('/', (req, res) => {
    res.send('AVANORA MD Bot Server Running ✅');
});

app.get('/health', (req, res) => {
    res.json({
        status: 'running',
        mongodb: mongoConnected ? 'connected' : 'disconnected',
        activeSessions: Object.keys(activeSockets).length
    });
});

async function startServer() {
    try {
        await fs.ensureDir(SESSION_BASE_PATH);

        await connectMongo();

        app.listen(PORT, () => {
            console.log(`AVANORA MD running on port ${PORT}`);
        });

        await restoreAllSessions();

    } catch (error) {
        console.error('Server startup failed:', error);
        process.exit(1);
    }
}

process.on('unhandledRejection', error => {
    console.error('Unhandled rejection:', error);
});

process.on('uncaughtException', error => {
    console.error('Uncaught exception:', error);
});

startServer();
