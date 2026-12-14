const express = require('express');
const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    fetchLatestWaWebVersion,
    makeCacheableSignalKeyStore,
    Browsers,
    delay
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const qrcode = require('qrcode');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const cors = require('cors');
const https = require('https');
const { exec } = require('child_process');
const crypto = require('crypto');
const antiBan = require('./antiban');

// ==================== SECURITY & ANTI-CLONE CONFIG ====================
const ACCESS_PIN = process.env.ACCESS_PIN || '201707';
const AUTH_SECRET = process.env.AUTH_SECRET || 'umbler-talk-anti-clone-secret-key-201707';
const VALID_TOKEN = crypto.createHmac('sha256', AUTH_SECRET).update(ACCESS_PIN).digest('hex');

const loginAttempts = new Map();
const MAX_ATTEMPTS = 5;
const LOCKOUT_TIME_MS = 15 * 60 * 1000;

function getClientIp(req) {
    const forwarded = req.headers['x-forwarded-for'];
    if (forwarded) return forwarded.split(',')[0].trim();
    return req.socket?.remoteAddress || req.ip || 'unknown';
}

function checkAuth(req, res, next) {
    const token = req.headers['x-access-token'] || req.query.token;
    if (token === VALID_TOKEN) {
        return next();
    }
    return res.status(401).json({ error: 'Acesso negado: Autenticação necessária.' });
}

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// ==================== ACTIVITY LOG RING BUFFER ====================
const activityLogs = [];
function logActivity(category, message, meta = {}) {
    const entry = {
        id: String(Date.now()) + '-' + Math.random().toString(36).slice(2, 6),
        time: Date.now(),
        category, // 'system' | 'incoming' | 'outgoing' | 'antiban' | 'flow' | 'security'
        message,
        meta
    };
    activityLogs.unshift(entry);
    if (activityLogs.length > 120) activityLogs.pop();
    console.log(`[${category.toUpperCase()}] ${message}`);
}

// ==================== PERSISTENT DATA STORAGE ====================
const DATA_FILE = path.join(__dirname, 'data.json');
const CHATS_FILE = path.join(__dirname, 'live_chats.json');
const STATES_FILE = path.join(__dirname, 'user_states.json');
const TAGS_FILE = path.join(__dirname, 'tags.json');
const QUICK_REPLIES_FILE = path.join(__dirname, 'quick_replies.json');
const CONFIG_FILE = path.join(__dirname, 'config.json');

let botData = { steps: [] };
let liveChats = {};
let userStates = {};
let tagsCatalog = [];
let quickReplies = [];

function safeLoadJson(filePath, fallback) {
    if (fs.existsSync(filePath)) {
        try {
            return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
        } catch (e) {
            console.error(`Error loading ${path.basename(filePath)}:`, e);
        }
    }
    return fallback;
}

function safeSaveJson(filePath, data) {
    try {
        fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
    } catch (e) {
        console.error(`Error saving ${path.basename(filePath)}:`, e);
    }
}

function loadAllData() {
    botData = safeLoadJson(DATA_FILE, { steps: [] });
    if (!Array.isArray(botData.steps)) botData.steps = [];

    liveChats = safeLoadJson(CHATS_FILE, {});
    tagsCatalog = safeLoadJson(TAGS_FILE, [
        { id: 't1', name: 'Novo Lead', color: '#6C5CE7' },
        { id: 't2', name: 'Em Atendimento', color: '#0EA5E9' },
        { id: 't3', name: 'Aguardando Pagamento', color: '#F59E0B' },
        { id: 't4', name: 'Pago / Convertido', color: '#10B981' },
        { id: 't5', name: 'Suporte Humano', color: '#EC4899' },
        { id: 't6', name: 'Pausado Anti-Denúncia', color: '#EF4444' }
    ]);
    quickReplies = safeLoadJson(QUICK_REPLIES_FILE, []);

    const rawStates = safeLoadJson(STATES_FILE, {});
    userStates = {};
    for (const jid in rawStates) {
        userStates[jid] = {
            currentStepIndex: typeof rawStates[jid].currentStepIndex === 'number' ? rawStates[jid].currentStepIndex : 0,
            status: rawStates[jid].status || 'running',
            lastActive: rawStates[jid].lastActive || Date.now(),
            answers: rawStates[jid].answers || {},
            pendingReply: null,
            waitTimeoutId: null
        };
    }
    logActivity('system', `Dados carregados: ${botData.steps.length} passos, ${Object.keys(liveChats).length} conversas, ${Object.keys(userStates).length} estados.`);
}

function saveData() { safeSaveJson(DATA_FILE, botData); }
function saveChats() { safeSaveJson(CHATS_FILE, liveChats); }
function saveTags() { safeSaveJson(TAGS_FILE, tagsCatalog); }
function saveQuickReplies() { safeSaveJson(QUICK_REPLIES_FILE, quickReplies); }

function saveUserStates() {
    const clean = {};
    for (const jid in userStates) {
        clean[jid] = {
            currentStepIndex: userStates[jid].currentStepIndex,
            status: userStates[jid].status,
            lastActive: userStates[jid].lastActive,
            answers: userStates[jid].answers || {}
        };
    }
    safeSaveJson(STATES_FILE, clean);
}

loadAllData();

// ==================== FFMPEG AUDIO CONVERTERS ====================
function convertToWhatsAppOpus(inputPath) {
    return new Promise((resolve) => {
        if (!fs.existsSync(inputPath)) {
            return resolve({ path: inputPath, seconds: 0 });
        }

        const dir = path.dirname(inputPath);
        const ext = path.extname(inputPath);
        const base = path.basename(inputPath, ext);
        const outputPath = path.join(dir, `${base}_v2_wa_opus.ogg`);

        if (fs.existsSync(outputPath)) {
            try {
                const stats = fs.statSync(outputPath);
                if (stats.size > 1000) {
                    const probeCmd = `ffprobe -i "${outputPath}" -show_entries format=duration -v quiet -of csv="p=0"`;
                    return exec(probeCmd, (probeErr, probeOut) => {
                        const dur = Math.max(Math.round(parseFloat(probeOut) || 0), 1);
                        resolve({ path: outputPath, seconds: dur });
                    });
                }
            } catch (e) {}
        }

        const cmd = `ffmpeg -y -i "${inputPath}" -vn -c:a libopus -b:a 64k -ar 48000 -ac 1 -af asetpts=N/SR/TB -f ogg "${outputPath}"`;
        exec(cmd, (err) => {
            if (err) {
                resolve({ path: inputPath, seconds: 0 });
            } else {
                const probeCmd = `ffprobe -i "${outputPath}" -show_entries format=duration -v quiet -of csv="p=0"`;
                exec(probeCmd, (probeErr, probeOut) => {
                    const dur = Math.max(Math.round(parseFloat(probeOut) || 0), 1);
                    resolve({ path: outputPath, seconds: dur });
                });
            }
        });
    });
}

function generateWaveform() {
    const samples = 64;
    const wave = new Uint8Array(samples);
    for (let i = 0; i < samples; i++) {
        const val = Math.floor(25 + 55 * Math.abs(Math.sin((i / samples) * Math.PI * 3)) + Math.random() * 15);
        wave[i] = Math.min(100, Math.max(10, val));
    }
    return wave;
}

function convertToUniversalAudio(inputPath, targetFormat = 'mp3') {
    return new Promise((resolve) => {
        if (!fs.existsSync(inputPath)) return resolve({ path: inputPath, seconds: 0, mimetype: 'audio/mpeg' });
        const dir = path.dirname(inputPath);
        const ext = path.extname(inputPath);
        const base = path.basename(inputPath, ext);
        const outExt = targetFormat === 'm4a' ? '.m4a' : '.mp3';
        const outputPath = path.join(dir, `${base}_universal${outExt}`);
        const mimetype = targetFormat === 'm4a' ? 'audio/mp4' : 'audio/mpeg';

        if (fs.existsSync(outputPath) && fs.statSync(outputPath).size > 1000) {
            const probeCmd = `ffprobe -i "${outputPath}" -show_entries format=duration -v quiet -of csv="p=0"`;
            return exec(probeCmd, (probeErr, probeOut) => {
                const dur = Math.max(Math.round(parseFloat(probeOut) || 0), 1);
                resolve({ path: outputPath, seconds: dur, mimetype });
            });
        }

        const codec = targetFormat === 'm4a' ? '-c:a aac -b:a 128k' : '-c:a libmp3lame -b:a 128k';
        const cmd = `ffmpeg -y -i "${inputPath}" -vn ${codec} -ar 44100 "${outputPath}"`;
        exec(cmd, (err) => {
            if (err) {
                resolve({ path: inputPath, seconds: 0, mimetype: 'audio/mpeg' });
            } else {
                const probeCmd = `ffprobe -i "${outputPath}" -show_entries format=duration -v quiet -of csv="p=0"`;
                exec(probeCmd, (probeErr, probeOut) => {
                    const dur = Math.max(Math.round(parseFloat(probeOut) || 0), 1);
                    resolve({ path: outputPath, seconds: dur, mimetype });
                });
            }
        });
    });
}

async function preConvertAudios() {
    try {
        for (const step of (botData.steps || [])) {
            if (step.media) {
                const ext = path.extname(step.media).toLowerCase();
                if (['.ogg', '.mp3', '.m4a', '.wav', '.aac', '.wma'].includes(ext)) {
                    const fullPath = path.join(__dirname, step.media);
                    if (fs.existsSync(fullPath)) await convertToWhatsAppOpus(fullPath);
                }
            }
        }
    } catch (e) {}
}

setTimeout(preConvertAudios, 2000);

// ==================== MULTER UPLOADS ====================
const storage = multer.diskStorage({
    destination: function (req, file, cb) {
        const uploadPath = path.join(__dirname, 'uploads');
        if (!fs.existsSync(uploadPath)) fs.mkdirSync(uploadPath, { recursive: true });
        cb(null, uploadPath);
    },
    filename: function (req, file, cb) {
        cb(null, Date.now() + path.extname(file.originalname));
    }
});
const upload = multer({ storage: storage });

// ==================== BAILEYS & 16-LAYER ANTI-BAN FORTRESS ====================
let sock = null;
let currentQR = '';
let clientReady = false;
let initStatus = 'disconnected';
let initError = '';
let connectedUser = null;
let readyTimestamp = Math.floor(Date.now() / 1000);
let consecutiveDisconnects = 0;

const AUTH_DIR = path.join(__dirname, 'auth_info_baileys');
const logger = pino({ level: 'silent' });
let isInitializing = false;

const processedMsgIds = new Set();
const lastIncomingKeys = new Map();
let offlinePresenceTimer = null;
let globalSendQueue = Promise.resolve();
let lastHandledJid = null;

// Layer 13: Incoming Message Debounce Aggregator (combines rapid burst messages like "Oi" + "tudo bem?")
const incomingDebounceMap = new Map(); // jid -> { texts: [], timer: Timeout }

function renderTemplate(text, jid) {
    if (!text || typeof text !== 'string') return '';
    const chat = liveChats[jid];
    const phone = chat?.phone || ('+' + String(jid || '').split('@')[0]);
    const name = (chat?.name && chat.name !== String(jid).split('@')[0]) ? chat.name : 'amigo(a)';
    return text
        .replace(/\{nome\}/gi, name)
        .replace(/\{telefone\}/gi, phone);
}

// Layer 1: Unwrap ephemeral / viewOnce / CTWA containers
function unwrapMessage(message) {
    if (!message) return null;
    if (message.ephemeralMessage?.message) return unwrapMessage(message.ephemeralMessage.message);
    if (message.viewOnceMessage?.message) return unwrapMessage(message.viewOnceMessage.message);
    if (message.viewOnceMessageV2?.message) return unwrapMessage(message.viewOnceMessageV2.message);
    if (message.viewOnceMessageV2Extension?.message) return unwrapMessage(message.viewOnceMessageV2Extension.message);
    if (message.documentWithCaptionMessage?.message) return unwrapMessage(message.documentWithCaptionMessage.message);
    if (message.editedMessage?.message) return unwrapMessage(message.editedMessage.message);
    if (message.deviceSentMessage?.message) return unwrapMessage(message.deviceSentMessage.message);
    if (message.futureProofMessage?.message) return unwrapMessage(message.futureProofMessage.message);
    if (message.botInvokeMessage?.message) return unwrapMessage(message.botInvokeMessage.message);
    return message;
}

// Layer 9: Automatic Stealth Offline Presence (Gaussian idle timer)
function scheduleOfflinePresence() {
    if (offlinePresenceTimer) clearTimeout(offlinePresenceTimer);
    offlinePresenceTimer = setTimeout(async () => {
        if (sock && clientReady) {
            try {
                await sock.sendPresenceUpdate('unavailable');
            } catch (e) {}
        }
    }, antiBan.gaussianInt(12000, 26000));
}

// Layer 2: Authentic Human Read Receipt (Gaussian pickup + length-proportional reading time)
async function simulateHumanRead(jid, incomingLen = 20) {
    if (!sock || !clientReady) return;
    const msgKey = lastIncomingKeys.get(jid);
    if (!msgKey) return;
    lastIncomingKeys.delete(jid);

    try {
        // 1. Human notices notification & picks up phone (Gaussian 1.2s - 2.6s)
        await delay(antiBan.gaussianInt(1200, 2600));
        // 2. Come online
        await sock.sendPresenceUpdate('available', jid);
        // 3. Mark message as read (blue ticks)
        await sock.readMessages([msgKey]);
        // 4. Reading time proportional to message length (0.9s to 2.2s)
        const readMs = Math.min(Math.max(850 + incomingLen * 14, 900), 2200) + antiBan.gaussianInt(150, 500);
        await delay(readMs);
        scheduleOfflinePresence();
    } catch (e) {}
}

// Layer 5 + 8: Global Single-Human Send Queue + Multi-Window Quota + Coffee Break
function enqueueHumanSend(jid, taskFn) {
    const nextTask = globalSendQueue.then(async () => {
        // Re-check hard safety gates before sending
        const gate = antiBan.canSendAutomatedMessage(jid);
        if (!gate.allowed) {
            logActivity('antiban', `🛡️ Envio bloqueado (${gate.reason}) para ${jid.split('@')[0]}: ${gate.message}`);
            return null;
        }

        // Enforce Coffee Break + Hourly + Per-Minute cooldowns
        while (true) {
            const cd = antiBan.getRequiredCooldownMs();
            if (cd.waitMs <= 0) break;

            // If hourly limit requires waiting > 10 min, abort cleanly instead of stalling queue forever
            if (cd.reason === 'hourly_limit' && cd.waitMs > 600000) {
                logActivity('antiban', `⏳ Limite por hora atingido. Envio para ${jid.split('@')[0]} adiado por segurança.`);
                return null;
            }

            if (cd.reason === 'coffee_break') {
                logActivity('antiban', `☕ Pausa Humana (Coffee Break) ativa: aguardando ${(cd.waitMs / 1000).toFixed(0)}s...`);
            } else {
                logActivity('antiban', `🛡️ Rate limit (${cd.reason}): resfriando ${(cd.waitMs / 1000).toFixed(1)}s...`);
            }
            await delay(Math.min(cd.waitMs, 30000));

            if (antiBan.getConfig().emergencyPaused) {
                logActivity('antiban', '🚨 Freio de Emergência acionado durante espera. Envio cancelado.');
                return null;
            }
        }

        if (lastHandledJid && lastHandledJid !== jid) {
            // Natural pause when switching between different chats
            await delay(antiBan.gaussianInt(1200, 2400));
        }
        lastHandledJid = jid;
        return await taskFn();
    }).catch((err) => {
        console.error('[Anti-Ban Queue Error]:', err);
    });
    globalSendQueue = nextTask;
    return nextTask;
}

// Layer 14: Single-Lead Focus Lock (with configurable Gaussian switch break)
let activeLeadJid = null;
let activeLeadLockTimer = null;
const waitingLeadsQueue = [];
let isProcessingNextLead = false;

function acquireLeadFocus(jid) {
    activeLeadJid = jid;
    if (activeLeadLockTimer) clearTimeout(activeLeadLockTimer);
    activeLeadLockTimer = setTimeout(() => {
        if (activeLeadJid === jid) releaseLeadFocus(jid);
    }, 240000);
}

function releaseLeadFocus(jid) {
    const qIdx = waitingLeadsQueue.findIndex(item => item.jid === jid);
    if (qIdx !== -1) waitingLeadsQueue.splice(qIdx, 1);
    if (activeLeadJid && activeLeadJid !== jid) return;
    activeLeadJid = null;
    if (activeLeadLockTimer) {
        clearTimeout(activeLeadLockTimer);
        activeLeadLockTimer = null;
    }
    processNextWaitingLead();
}

function processNextWaitingLead() {
    if (isProcessingNextLead || activeLeadJid || waitingLeadsQueue.length === 0) return;
    isProcessingNextLead = true;
    const cfg = antiBan.getConfig();
    const minMs = (Number(cfg.leadSwitchSecMin) || 16) * 1000;
    const maxMs = (Number(cfg.leadSwitchSecMax) || 30) * 1000;
    const cooldownMs = antiBan.gaussianInt(minMs, maxMs);

    logActivity('antiban', `${waitingLeadsQueue.length} lead(s) em fila. Respiro humano de ${(cooldownMs / 1000).toFixed(1)}s antes do próximo.`);
    setTimeout(async () => {
        isProcessingNextLead = false;
        if (activeLeadJid || waitingLeadsQueue.length === 0) return;
        const nextItem = waitingLeadsQueue.shift();
        if (nextItem) {
            acquireLeadFocus(nextItem.jid);
            try {
                await nextItem.actionFn();
            } catch (e) {
                releaseLeadFocus(nextItem.jid);
            }
        }
    }, cooldownMs);
}

function runOrQueueLeadSequence(jid, actionFn) {
    if (activeLeadJid === jid || (!activeLeadJid && !isProcessingNextLead && waitingLeadsQueue.length === 0)) {
        acquireLeadFocus(jid);
        actionFn().catch(() => releaseLeadFocus(jid));
        return;
    }
    const existingIdx = waitingLeadsQueue.findIndex(item => item.jid === jid);
    if (existingIdx !== -1) {
        waitingLeadsQueue[existingIdx].actionFn = actionFn;
    } else {
        waitingLeadsQueue.push({ jid, actionFn });
        logActivity('antiban', `Foco Único: ${jid.split('@')[0]} entrou na fila (posição ${waitingLeadsQueue.length}).`);
    }
    if (!activeLeadJid && !isProcessingNextLead) {
        processNextWaitingLead();
    }
}

// ==================== CHAT HELPERS ====================
function ensureChatRecord(jid, pushName) {
    const rawNumber = jid.split('@')[0];
    if (!liveChats[jid]) {
        liveChats[jid] = {
            id: jid,
            name: pushName || rawNumber,
            phone: '+' + rawNumber,
            lastMessage: '',
            timestamp: Date.now(),
            unread: 0,
            botStatus: 'active',
            status: 'open',
            tags: ['Novo Lead'],
            notes: [],
            messages: []
        };
    } else {
        if (!Array.isArray(liveChats[jid].tags)) liveChats[jid].tags = [];
        if (!Array.isArray(liveChats[jid].notes)) liveChats[jid].notes = [];
        if (!liveChats[jid].status) liveChats[jid].status = 'open';
        if (pushName && pushName !== rawNumber) liveChats[jid].name = pushName;
    }
    return liveChats[jid];
}

function addTagToChat(jid, tagName) {
    if (!tagName) return;
    const chat = ensureChatRecord(jid);
    if (!chat.tags.includes(tagName)) {
        chat.tags.push(tagName);
        saveChats();
    }
}

function addInternalNote(jid, text, author = 'Sistema') {
    const chat = ensureChatRecord(jid);
    chat.notes.push({
        id: String(Date.now()) + '-' + Math.random().toString(36).slice(2, 5),
        text,
        author,
        timestamp: Date.now()
    });
    saveChats();
}

function recordIncomingMessage(jid, text, msg) {
    const rawNumber = jid.split('@')[0];
    const pushName = msg?.pushName || rawNumber;
    const chat = ensureChatRecord(jid, pushName);

    chat.lastMessage = text || 'Mídia recebida';
    chat.timestamp = Date.now();
    chat.unread = (chat.unread || 0) + 1;
    chat.status = 'open';

    chat.messages.push({
        id: msg?.key?.id || String(Date.now()),
        fromMe: false,
        sender: 'contact',
        text: text || '',
        timestamp: Date.now()
    });

    if (chat.messages.length > 100) chat.messages.shift();
    saveChats();
}

function recordOutgoingMessage(jid, text, mediaPath, sender = 'bot') {
    const chat = ensureChatRecord(jid);
    chat.lastMessage = text || (mediaPath ? '📎 Mídia enviada' : '');
    chat.timestamp = Date.now();

    chat.messages.push({
        id: String(Date.now()) + '-' + Math.random().toString(36).slice(2, 4),
        fromMe: true,
        sender,
        text: text || '',
        media: mediaPath || null,
        timestamp: Date.now()
    });

    if (chat.messages.length > 100) chat.messages.shift();
    saveChats();
}

// ==================== BAILEYS SOCKET INITIALIZATION (LAYER 10 + 15) ====================
function cleanCloseSock() {
    if (sock) {
        try {
            sock.ev.removeAllListeners('connection.update');
            sock.ev.removeAllListeners('creds.update');
            sock.ev.removeAllListeners('messages.upsert');
            sock.end(undefined);
        } catch (e) {}
        sock = null;
    }
}

async function initWhatsApp() {
    if (isInitializing) return;
    if (sock && clientReady) return;

    isInitializing = true;
    logActivity('system', 'Iniciando conexão Baileys com Fortaleza Anti-Ban 16 Camadas...');
    initStatus = 'connecting';
    initError = '';

    try {
        if (!fs.existsSync(AUTH_DIR)) fs.mkdirSync(AUTH_DIR, { recursive: true });

        const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
        const { version, isLatest } = await Promise.race([
            fetchLatestWaWebVersion({}),
            new Promise((_, rej) => setTimeout(() => rej(new Error('WA Web version timeout')), 10000))
        ]).catch(async () => {
            return await fetchLatestBaileysVersion().catch(() => ({ version: [2, 3000, 1056616254], isLatest: false }));
        });

        logActivity('system', `Baileys WA Web v${version.join('.')} (latest: ${isLatest})`);
        cleanCloseSock();

        // Layer 10: Consistent Browser Fingerprint (never mutates randomly across reconnects)
        sock = makeWASocket({
            version,
            logger,
            printQRInTerminal: false,
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, logger)
            },
            browser: Browsers.windows('Chrome'),
            markOnlineOnConnect: false,
            generateHighQualityLinkPreview: false,
            syncFullHistory: false,
            keepAliveIntervalMs: 18000,
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 60000,
            retryRequestDelayMs: 1500,
            maxMsgRetryCount: 2
        });

        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                initStatus = 'waiting_qr';
                consecutiveDisconnects = 0;
                qrcode.toDataURL(qr, (err, url) => {
                    if (!err) currentQR = url;
                });
                logActivity('system', 'Novo QR Code gerado. Aguardando pareamento.');
            }

            if (connection === 'close') {
                consecutiveDisconnects++;
                const statusCode = (lastDisconnect?.error)?.output?.statusCode || (lastDisconnect?.error)?.statusCode;
                const errorMsg = lastDisconnect?.error?.message || String(lastDisconnect?.error || '');
                const isLoggedOut = statusCode === DisconnectReason.loggedOut;

                clientReady = false;
                cleanCloseSock();

                // Layer 15: Conflict (440) = another WhatsApp Web session replaced this one -> NEVER fight in a reconnect storm!
                if (statusCode === 440 || statusCode === DisconnectReason.connectionReplaced) {
                    logActivity('antiban', '⚠️ Sessão substituída em outro local (440). Reconexão pausada por 60s para evitar tempestade de reconexão.');
                    initStatus = 'disconnected';
                    initError = 'Sessão substituída (440). Aguardando 60s antes de reconectar com segurança.';
                    setTimeout(initWhatsApp, 60000);
                    return;
                }

                const isExplicitLogout = isLoggedOut || statusCode === 401 || statusCode === 403;
                const isUnregisteredTimeout = !clientReady && (statusCode === 408 || statusCode === DisconnectReason.timedOut);
                if (isExplicitLogout || isUnregisteredTimeout) {
                    logActivity('system', `Sessão encerrada pelo WhatsApp (${statusCode}). Limpando credenciais.`);
                    connectedUser = null;
                    initStatus = 'waiting_qr';
                    initError = isExplicitLogout
                        ? 'Dispositivo desconectado pelo WhatsApp. Conecte novamente via Código de 8 Dígitos ou QR Code.'
                        : 'Tempo de pareamento expirado. Gerando nova sessão limpa...';
                    consecutiveDisconnects = 0;
                    currentQR = '';
                    try { fs.rmSync(AUTH_DIR, { recursive: true, force: true }); } catch (e) {}
                    setTimeout(initWhatsApp, 2000);
                } else {
                    // Layer 15: Exponential Backoff + Circuit Breaker against Reconnect Storm
                    const isRestartRequired = statusCode === DisconnectReason.restartRequired || statusCode === 515;
                    const delayMs = isRestartRequired
                        ? 2000
                        : Math.min(Math.pow(2, Math.min(consecutiveDisconnects, 6)) * 1500, 60000);
                    logActivity('system', `Reconexão segura em ${(delayMs / 1000).toFixed(1)}s (tentativa #${consecutiveDisconnects}, código ${statusCode || errorMsg})...`);
                    initStatus = 'connecting';
                    initError = 'Reconectando ao WhatsApp com backoff seguro...';
                    setTimeout(initWhatsApp, delayMs);
                }
            } else if (connection === 'open') {
                clientReady = true;
                consecutiveDisconnects = 0;
                initStatus = 'ready';
                currentQR = '';
                initError = '';
                readyTimestamp = Math.floor(Date.now() / 1000);

                const rawId = sock.user?.id || '';
                const phone = rawId.split(':')[0] || rawId.split('@')[0];
                connectedUser = {
                    id: rawId,
                    phone: '+' + phone,
                    name: sock.user?.name || phone
                };

                logActivity('system', `WhatsApp conectado: +${phone} (Fortaleza Anti-Ban 16 Camadas ativa).`);
                scheduleOfflinePresence();
            }
        });

        sock.ev.on('messages.upsert', async (m) => {
            try {
                if (m.type !== 'notify') return;

                for (const msg of m.messages) {
                    try {
                        if (!msg.key || msg.key.fromMe) continue;

                        const jid = msg.key.remoteJid;
                        // Layer 1: Direct 1-on-1 user chats ONLY
                        if (!jid || jid.endsWith('@g.us') || jid.includes('broadcast') || jid.endsWith('@newsletter')) continue;

                        const msgTimestamp = Number(msg.messageTimestamp) || Math.floor(Date.now() / 1000);
                        if (msgTimestamp < readyTimestamp - 5) continue;

                        const rawMsg = unwrapMessage(msg.message);
                        if (!rawMsg) continue;

                        if (
                            rawMsg.protocolMessage ||
                            rawMsg.senderKeyDistributionMessage ||
                            rawMsg.reactionMessage ||
                            rawMsg.pollUpdateMessage ||
                            rawMsg.keepInChatMessage ||
                            rawMsg.pinInChatMessage ||
                            rawMsg.encReactionMessage
                        ) {
                            continue;
                        }

                        const text = (
                            rawMsg.conversation ||
                            rawMsg.extendedTextMessage?.text ||
                            rawMsg.imageMessage?.caption ||
                            rawMsg.videoMessage?.caption ||
                            rawMsg.buttonsResponseMessage?.selectedDisplayText ||
                            rawMsg.listResponseMessage?.title ||
                            rawMsg.templateButtonReplyMessage?.selectedDisplayText ||
                            ''
                        ).trim();

                        const mediaTypeLabel =
                            rawMsg.audioMessage ? '[Áudio recebido]' :
                            rawMsg.imageMessage ? '[Imagem recebida]' :
                            rawMsg.videoMessage ? '[Vídeo recebido]' :
                            rawMsg.documentMessage ? '[Documento recebido]' :
                            rawMsg.stickerMessage ? '[Figurinha]' :
                            (rawMsg.contactMessage || rawMsg.contactsArrayMessage) ? '[Contato]' :
                            (rawMsg.locationMessage || rawMsg.liveLocationMessage) ? '[Localização]' : '';

                        const incomingContent = text || mediaTypeLabel;
                        if (!incomingContent) continue;

                        if (msg.key.id) {
                            if (processedMsgIds.has(msg.key.id)) continue;
                            processedMsgIds.add(msg.key.id);
                            if (processedMsgIds.size > 2500) {
                                const firstKey = processedMsgIds.values().next().value;
                                processedMsgIds.delete(firstKey);
                            }
                        }

                        logActivity('incoming', `${jid.split('@')[0]}: "${incomingContent.slice(0, 80)}"`);
                        lastIncomingKeys.set(jid, msg.key);
                        recordIncomingMessage(jid, incomingContent, msg);

                        if (!clientReady) continue;

                        // Layer 1B: Bot-Loop / Flood Guard (detects another bot spamming us)
                        if (antiBan.checkIncomingBotLoop(jid)) {
                            logActivity('antiban', `🛡️ Loop/Flood detectado de ${jid.split('@')[0]} (6+ msgs em 12s). Bot pausado para evitar loop infinito!`);
                            if (liveChats[jid]) {
                                liveChats[jid].botStatus = 'paused';
                                addInternalNote(jid, '🛡️ Bot pausado automaticamente por detecção de flood/possível outro robô.', 'Escudo Anti-Ban');
                                saveChats();
                            }
                            continue;
                        }

                        // Layer 11: Immediate Anti-Report & Opt-Out Check (before debounce!)
                        const hostileCheck = antiBan.detectHostileOrOptOut(incomingContent);
                        if (hostileCheck.matched) {
                            handleAntiReportTrigger(jid, incomingContent, hostileCheck.term);
                            continue;
                        }

                        // Layer 13: Incoming Message Debounce Aggregator
                        // Waits for the customer to finish sending burst messages ("Oi" -> "tudo bem?" -> "preço?") before reacting ONCE
                        const cfg = antiBan.getConfig();
                        if (cfg.debounceEnabled && incomingContent.toLowerCase() !== '#reset' && incomingContent.toLowerCase() !== '#reiniciar') {
                            const existing = incomingDebounceMap.get(jid);
                            if (existing) {
                                clearTimeout(existing.timer);
                                existing.texts.push(incomingContent);
                            }
                            const texts = existing ? existing.texts : [incomingContent];
                            const debounceMs = antiBan.gaussianInt(cfg.debounceMsMin || 4500, cfg.debounceMsMax || 7500);

                            const timer = setTimeout(() => {
                                incomingDebounceMap.delete(jid);
                                const combined = texts.join('\n');
                                handleFlowForUser(jid, combined).catch(console.error);
                            }, debounceMs);

                            incomingDebounceMap.set(jid, { texts, timer });
                        } else {
                            await handleFlowForUser(jid, incomingContent);
                        }
                    } catch (msgErr) {
                        console.error('Error handling single message:', msgErr);
                    }
                }
            } catch (err) {
                console.error('Error in messages.upsert:', err);
            }
        });
    } catch (err) {
        console.error('Baileys init error:', err);
        initStatus = 'error';
        initError = err.message || String(err);
        cleanCloseSock();
        setTimeout(initWhatsApp, 8000);
    } finally {
        isInitializing = false;
    }
}

function handleAntiReportTrigger(jid, rawText, matchedTerm) {
    logActivity('antiban', `🛡️ Escudo Anti-Denúncia (${matchedTerm}) ativado para ${jid.split('@')[0]}. Bot pausado e contato protegido.`);
    antiBan.recordAntiReportTrigger();

    // Cancel any pending debounce or wait timer
    const deb = incomingDebounceMap.get(jid);
    if (deb) {
        clearTimeout(deb.timer);
        incomingDebounceMap.delete(jid);
    }
    if (userStates[jid]?.waitTimeoutId) clearTimeout(userStates[jid].waitTimeoutId);

    userStates[jid] = {
        ...(userStates[jid] || { currentStepIndex: 0, answers: {} }),
        status: 'paused',
        lastActive: Date.now(),
        pendingReply: null,
        waitTimeoutId: null
    };
    saveUserStates();

    const chat = ensureChatRecord(jid);
    chat.botStatus = 'paused';
    addTagToChat(jid, 'Pausado Anti-Denúncia');
    addInternalNote(jid, `🛡️ Escudo Anti-Denúncia ativado (termo: "${matchedTerm}") na mensagem: "${rawText}"`, 'Escudo Anti-Ban');

    if (antiBan.getConfig().antiReportAutoBlacklist) {
        antiBan.addToBlacklist(jid, `Auto Anti-Denúncia (${matchedTerm})`);
    }

    saveChats();
    releaseLeadFocus(jid);
}

// ==================== FLOW EXECUTION ENGINE ====================
const userLocks = new Set();

async function handleFlowForUser(jid, incomingText) {
    const rawText = (incomingText || '').trim();

    // Manual reset command
    if (rawText.toLowerCase() === '#reset' || rawText.toLowerCase() === '#reiniciar') {
        logActivity('flow', `${jid.split('@')[0]} enviou ${rawText}. Fluxo reiniciado.`);
        if (userStates[jid]?.waitTimeoutId) clearTimeout(userStates[jid].waitTimeoutId);
        delete userStates[jid];
        saveUserStates();
        releaseLeadFocus(jid);
        antiBan.removeFromBlacklist(jid);
        if (liveChats[jid]) {
            liveChats[jid].botStatus = 'active';
            saveChats();
        }
        if (sock && clientReady && !antiBan.getConfig().emergencyPaused) {
            await simulateHumanRead(jid, rawText.length);
            await sock.sendMessage(jid, {
                text: antiBan.humanizeText('🔄 O seu fluxo foi reiniciado com sucesso!\nEnvie qualquer mensagem para começar novamente.')
            });
        }
        return;
    }

    // Hard Anti-Ban Gates (Emergency Brake, Blacklist, Sleep Schedule, Daily Quotas)
    const gate = antiBan.canSendAutomatedMessage(jid);
    if (!gate.allowed) {
        logActivity('antiban', `🛡️ Fluxo retido para ${jid.split('@')[0]}: ${gate.message}`);
        return;
    }

    if (liveChats[jid] && liveChats[jid].botStatus === 'paused') return;

    const state = userStates[jid];
    if (state && (state.status === 'completed' || state.status === 'paused')) return;

    if (state && state.status === 'sending_question') {
        state.pendingReply = rawText || '[Resposta]';
        saveUserStates();
        return;
    }

    if (state && state.status === 'waiting_reply') {
        logActivity('flow', `${jid.split('@')[0]} respondeu à pergunta #${state.currentStepIndex + 1}. Avançando fluxo.`);
        if (!state.answers) state.answers = {};
        state.answers[state.currentStepIndex] = rawText || '[Resposta]';
        state.status = 'running';
        state.lastActive = Date.now();
        state.pendingReply = null;
        saveUserStates();

        const nextStepIdx = state.currentStepIndex + 1;
        runOrQueueLeadSequence(jid, async () => {
            await simulateHumanRead(jid, rawText.length);
            await executeStep(jid, nextStepIdx);
        });
        return;
    }

    if (state && state.status === 'running') return;

    // Start new automated funnel (Inbound-Only rule)
    logActivity('flow', `Iniciando fluxo automático para ${jid.split('@')[0]}`);
    userStates[jid] = {
        currentStepIndex: 0,
        status: 'running',
        lastActive: Date.now(),
        answers: {},
        pendingReply: null,
        waitTimeoutId: null
    };
    saveUserStates();

    runOrQueueLeadSequence(jid, async () => {
        await simulateHumanRead(jid, rawText.length);
        await executeStep(jid, 0);
    });
}

async function executeStep(jid, stepIndex) {
    if (userLocks.has(jid)) {
        setTimeout(() => executeStep(jid, stepIndex), 1000);
        return;
    }
    userLocks.add(jid);

    try {
        const steps = botData.steps || [];

        if (userStates[jid]?.waitTimeoutId) {
            clearTimeout(userStates[jid].waitTimeoutId);
            userStates[jid].waitTimeoutId = null;
        }

        if (liveChats[jid]?.botStatus === 'paused' || userStates[jid]?.status === 'paused') {
            releaseLeadFocus(jid);
            return;
        }

        const gate = antiBan.canSendAutomatedMessage(jid);
        if (!gate.allowed) {
            logActivity('antiban', `🛡️ Passo ${stepIndex + 1} pausado (${gate.reason}): ${gate.message}`);
            releaseLeadFocus(jid);
            return;
        }

        if (stepIndex >= steps.length) {
            logActivity('flow', `Fluxo concluído para ${jid.split('@')[0]}`);
            userStates[jid] = {
                currentStepIndex: steps.length,
                status: 'completed',
                lastActive: Date.now(),
                answers: userStates[jid]?.answers || {},
                waitTimeoutId: null
            };
            saveUserStates();
            releaseLeadFocus(jid);
            scheduleOfflinePresence();
            return;
        }

        acquireLeadFocus(jid);

        const step = steps[stepIndex];
        logActivity('flow', `Passo ${stepIndex + 1}/${steps.length} (${step.type}) -> ${jid.split('@')[0]}`);

        if (step.type === 'tag') {
            if (step.tag) addTagToChat(jid, step.tag);
            userStates[jid] = {
                currentStepIndex: stepIndex,
                status: 'running',
                lastActive: Date.now(),
                answers: userStates[jid]?.answers || {},
                waitTimeoutId: null
            };
            saveUserStates();
            userLocks.delete(jid);
            return executeStep(jid, stepIndex + 1);
        } else if (step.type === 'handoff') {
            if (step.text || step.media) await sendStepPayload(jid, step);
            addTagToChat(jid, step.tag || 'Suporte Humano');
            addInternalNote(jid, '👤 Fluxo transferiu o atendimento para um atendente humano.', 'Chatbot');
            if (liveChats[jid]) {
                liveChats[jid].botStatus = 'paused';
                saveChats();
            }
            userStates[jid] = {
                currentStepIndex: stepIndex,
                status: 'paused',
                lastActive: Date.now(),
                answers: userStates[jid]?.answers || {},
                waitTimeoutId: null
            };
            saveUserStates();
            releaseLeadFocus(jid);
            scheduleOfflinePresence();
            return;
        } else if (step.type === 'message') {
            userStates[jid] = {
                currentStepIndex: stepIndex,
                status: 'running',
                lastActive: Date.now(),
                answers: userStates[jid]?.answers || {},
                waitTimeoutId: null
            };
            saveUserStates();

            await sendStepPayload(jid, step);

            const nextStep = steps[stepIndex + 1];
            if (nextStep && nextStep.type !== 'wait' && nextStep.type !== 'tag') {
                await delay(antiBan.gaussianInt(1400, 2800));
            }

            if (userStates[jid] && userStates[jid].status === 'running' && liveChats[jid]?.botStatus !== 'paused') {
                userLocks.delete(jid);
                return executeStep(jid, stepIndex + 1);
            } else {
                releaseLeadFocus(jid);
            }
        } else if (step.type === 'wait') {
            userStates[jid] = {
                currentStepIndex: stepIndex,
                status: 'running',
                lastActive: Date.now(),
                answers: userStates[jid]?.answers || {},
                waitTimeoutId: null
            };
            saveUserStates();

            // Gaussian humanized wait jitter (+0.8s to +2.2s + 10-20% variance)
            const baseSec = Math.max(parseFloat(step.duration) || 1.5, 1);
            const jitterSec = (antiBan.gaussianInt(8, 22) / 10) + (baseSec * (antiBan.gaussianInt(10, 20) / 100));
            const totalDelayMs = Math.round((baseSec + jitterSec) * 1000);
            logActivity('antiban', `Espera Gaussiana no passo ${stepIndex + 1}: ${baseSec}s -> ${(totalDelayMs / 1000).toFixed(1)}s`);

            const isLongWait = baseSec >= 90;
            if (isLongWait) releaseLeadFocus(jid);

            const timeoutId = setTimeout(() => {
                if (userStates[jid] && userStates[jid].status === 'running' && liveChats[jid]?.botStatus !== 'paused') {
                    if (isLongWait) {
                        runOrQueueLeadSequence(jid, () => executeStep(jid, stepIndex + 1));
                    } else {
                        executeStep(jid, stepIndex + 1);
                    }
                } else {
                    releaseLeadFocus(jid);
                }
            }, totalDelayMs);
            userStates[jid].waitTimeoutId = timeoutId;
        } else if (step.type === 'question') {
            userStates[jid] = {
                currentStepIndex: stepIndex,
                status: 'sending_question',
                lastActive: Date.now(),
                answers: userStates[jid]?.answers || {},
                pendingReply: null,
                waitTimeoutId: null
            };
            saveUserStates();

            await sendStepPayload(jid, step);

            if (userStates[jid] && liveChats[jid]?.botStatus !== 'paused') {
                if (userStates[jid].pendingReply) {
                    const buffered = userStates[jid].pendingReply;
                    userStates[jid].answers[stepIndex] = buffered;
                    userStates[jid].pendingReply = null;
                    userStates[jid].status = 'running';
                    userStates[jid].lastActive = Date.now();
                    saveUserStates();

                    await simulateHumanRead(jid, buffered.length);
                    userLocks.delete(jid);
                    return executeStep(jid, stepIndex + 1);
                } else {
                    userStates[jid].status = 'waiting_reply';
                    userStates[jid].lastActive = Date.now();
                    saveUserStates();
                    releaseLeadFocus(jid);
                    scheduleOfflinePresence();
                    logActivity('flow', `🛑 Pergunta #${stepIndex + 1} enviada. Aguardando resposta de ${jid.split('@')[0]}.`);
                }
            } else {
                releaseLeadFocus(jid);
            }
        }
    } catch (err) {
        console.error(`Error in executeStep for ${jid}:`, err);
        releaseLeadFocus(jid);
    } finally {
        userLocks.delete(jid);
    }
}

async function simulateRealisticTyping(jid, textLength) {
    const totalMs = Math.min(Math.max(textLength * antiBan.gaussianInt(24, 38), 1500), 4200) + antiBan.gaussianInt(150, 450);
    try { await sock.sendPresenceUpdate('composing', jid); } catch (e) {}

    if (totalMs > 3200) {
        // Mid-typing human thinking pause!
        const firstHalf = Math.round(totalMs * 0.45);
        await delay(firstHalf);
        try { await sock.sendPresenceUpdate('paused', jid); } catch (e) {}
        await delay(antiBan.gaussianInt(400, 900));
        try { await sock.sendPresenceUpdate('composing', jid); } catch (e) {}
        await delay(totalMs - firstHalf);
    } else {
        await delay(totalMs);
    }
    try { await sock.sendPresenceUpdate('paused', jid); } catch (e) {}
    await delay(antiBan.gaussianInt(150, 350));
}

async function sendMediaPayloadRaw(jid, text, mediaRelativePath, sender = 'bot') {
    const resolvedText = renderTemplate(text || '', jid);
    // Apply Spintax + Zero-Width randomization on automated sends
    const safeCaption = resolvedText
        ? (sender === 'bot' ? antiBan.humanizeText(resolvedText) : resolvedText)
        : undefined;
    const displayCaption = resolvedText ? antiBan.resolveSpintax(resolvedText) : '';

    const isAudio = mediaRelativePath && (
        mediaRelativePath.endsWith('.mp3') ||
        mediaRelativePath.endsWith('.ogg') ||
        mediaRelativePath.endsWith('.m4a') ||
        mediaRelativePath.endsWith('.wav')
    );

    let mediaSent = false;
    if (mediaRelativePath) {
        const mediaFullPath = path.join(__dirname, mediaRelativePath);
        if (fs.existsSync(mediaFullPath)) {
            const ext = path.extname(mediaFullPath).toLowerCase();
            const rawBuffer = fs.readFileSync(mediaFullPath);

            if (isAudio) {
                const audioInfo = await convertToUniversalAudio(mediaFullPath, 'm4a');
                const audioBuffer = antiBan.humanizeMediaBuffer(fs.readFileSync(audioInfo.path));
                await sock.sendMessage(jid, {
                    audio: audioBuffer,
                    mimetype: 'audio/mp4',
                    ptt: true,
                    seconds: audioInfo.seconds > 0 ? audioInfo.seconds : undefined,
                    waveform: generateWaveform()
                });
                recordOutgoingMessage(jid, '', mediaRelativePath, sender);
                mediaSent = true;
            } else if (['.jpg', '.jpeg', '.png', '.gif', '.webp'].includes(ext)) {
                const imgBuffer = antiBan.humanizeMediaBuffer(rawBuffer);
                await sock.sendMessage(jid, { image: imgBuffer, caption: safeCaption });
                recordOutgoingMessage(jid, displayCaption, mediaRelativePath, sender);
                return;
            } else if (['.mp4', '.mov', '.avi'].includes(ext)) {
                const vidBuffer = antiBan.humanizeMediaBuffer(rawBuffer);
                try {
                    await sock.sendMessage(jid, { video: vidBuffer, mimetype: 'video/mp4', caption: safeCaption });
                } catch (vidErr) {
                    await sock.sendMessage(jid, { document: vidBuffer, mimetype: 'video/mp4', fileName: path.basename(mediaFullPath), caption: safeCaption });
                }
                recordOutgoingMessage(jid, displayCaption, mediaRelativePath, sender);
                return;
            } else {
                const docBuffer = antiBan.humanizeMediaBuffer(rawBuffer);
                await sock.sendMessage(jid, {
                    document: docBuffer,
                    mimetype: 'application/octet-stream',
                    fileName: path.basename(mediaFullPath),
                    caption: safeCaption
                });
                recordOutgoingMessage(jid, displayCaption, mediaRelativePath, sender);
                return;
            }
        }
    }

    if (resolvedText && (!mediaSent || isAudio)) {
        if (isAudio) {
            await delay(antiBan.gaussianInt(1800, 3200));
            await simulateRealisticTyping(jid, resolvedText.length);
        }
        await sock.sendMessage(jid, { text: safeCaption });
        recordOutgoingMessage(jid, displayCaption, null, sender);
    }
}

async function sendStepPayload(jid, step) {
    if (!sock || !clientReady) return;

    return enqueueHumanSend(jid, async () => {
        if (!sock || !clientReady) return;

        try {
            const resolvedText = renderTemplate(step.text || '', jid);
            const isAudio = step.media && /\.(mp3|ogg|m4a|wav)$/i.test(step.media);
            const hasVisualMedia = step.media && !isAudio;

            try { await sock.sendPresenceUpdate('available', jid); } catch (e) {}

            // Layer 3: Ultra-Realistic Typing / Audio Recording Cadence
            if (isAudio) {
                try { await sock.sendPresenceUpdate('recording', jid); } catch (e) {}
                // Estimate realistic recording duration (2.8s to 5.2s Gaussian)
                let recMs = antiBan.gaussianInt(2800, 5200);
                while (recMs > 4000) {
                    await delay(3500);
                    try { await sock.sendPresenceUpdate('recording', jid); } catch (e) {}
                    recMs -= 3500;
                }
                if (recMs > 0) await delay(recMs);
                try { await sock.sendPresenceUpdate('paused', jid); } catch (e) {}
                await delay(antiBan.gaussianInt(150, 350));
            } else if (hasVisualMedia) {
                await delay(antiBan.gaussianInt(1100, 2000));
                if (resolvedText) {
                    await simulateRealisticTyping(jid, resolvedText.length);
                }
            } else {
                await simulateRealisticTyping(jid, resolvedText ? resolvedText.length : 25);
            }

            await sendMediaPayloadRaw(jid, resolvedText, step.media, 'bot');

            // Update persisted Anti-Ban quotas & check Coffee Break trigger
            const { triggeredBreakSec } = antiBan.recordSuccessfulOutgoing(jid);
            logActivity('outgoing', `Bot -> ${jid.split('@')[0]}: ${resolvedText ? resolvedText.slice(0, 60) : '[Mídia]'}`);
            if (triggeredBreakSec > 0) {
                logActivity('antiban', `☕ Pausa Humana automática agendada: ${Math.round(triggeredBreakSec / 60)} min (${triggeredBreakSec}s) para simular descanso natural.`);
            }

            scheduleOfflinePresence();
        } catch (err) {
            console.error(`Error sending step payload to ${jid}:`, err);
        }
    });
}

// ==================== API ROUTES ====================

app.post('/api/verify-pin', (req, res) => {
    const ip = getClientIp(req);
    const now = Date.now();
    const record = loginAttempts.get(ip) || { count: 0, lockedUntil: 0 };

    if (record.lockedUntil && now < record.lockedUntil) {
        const remainingMin = Math.ceil((record.lockedUntil - now) / 60000);
        return res.status(429).json({
            error: `Muitas tentativas incorretas. Acesso bloqueado por segurança por mais ${remainingMin} minuto(s).`
        });
    }

    const { pin } = req.body || {};
    if (pin && String(pin).trim() === ACCESS_PIN) {
        loginAttempts.delete(ip);
        logActivity('security', `Painel desbloqueado pelo IP ${ip}`);
        return res.json({ success: true, token: VALID_TOKEN });
    }

    record.count = (record.count || 0) + 1;
    if (record.count >= MAX_ATTEMPTS) {
        record.lockedUntil = now + LOCKOUT_TIME_MS;
        loginAttempts.set(ip, record);
        logActivity('security', `IP ${ip} bloqueado por 15 min após ${MAX_ATTEMPTS} PINs incorretos.`);
        return res.status(429).json({ error: 'Número máximo de tentativas excedido. Bloqueado por 15 minutos.' });
    }

    loginAttempts.set(ip, record);
    const remaining = MAX_ATTEMPTS - record.count;
    return res.status(401).json({ error: `PIN incorreto. Você tem mais ${remaining} tentativa(s) antes do bloqueio temporário.` });
});

app.get('/api/status', (req, res) => {
    const token = req.headers['x-access-token'] || req.query.token;
    if (token !== VALID_TOKEN) {
        return res.json({ locked: true, ready: false, status: 'locked' });
    }

    const totalUnread = Object.values(liveChats).reduce((acc, c) => acc + (c.unread || 0), 0);
    const ab = antiBan.getTelemetry();

    res.json({
        ready: clientReady,
        qr: currentQR,
        status: initStatus,
        error: initError,
        user: connectedUser,
        totalUnread,
        antiBan: {
            active: ab.active,
            layers: ab.layers,
            safetyScore: ab.safetyScore,
            profile: ab.profile,
            emergencyPaused: ab.emergencyPaused,
            msgsLastMinute: ab.counts.lastMinute,
            maxMsgsPerMinute: ab.limits.maxMsgsPerMinute,
            activeLead: activeLeadJid ? activeLeadJid.split('@')[0] : null,
            queueLength: waitingLeadsQueue.length
        }
    });
});

// Full Anti-Ban Control Center API
app.get('/api/antiban', checkAuth, (req, res) => {
    const ab = antiBan.getTelemetry();
    res.json({
        success: true,
        antiBan: {
            ...ab,
            activeLead: activeLeadJid ? activeLeadJid.split('@')[0] : null,
            queueLength: waitingLeadsQueue.length
        }
    });
});

app.post('/api/antiban/config', checkAuth, (req, res) => {
    const updated = antiBan.updateConfig(req.body || {});
    logActivity('antiban', `⚙️ Configurações Anti-Ban atualizadas (Perfil: ${updated.profile}, Limite: ${updated.maxMsgsPerMinute}/min, ${updated.maxMsgsPerDay}/dia).`);
    res.json({ success: true, antiBan: antiBan.getTelemetry() });
});

app.post('/api/antiban/emergency', checkAuth, (req, res) => {
    const current = antiBan.getConfig().emergencyPaused;
    const nextVal = req.body?.paused !== undefined ? Boolean(req.body.paused) : !current;
    antiBan.updateConfig({ emergencyPaused: nextVal });
    if (nextVal) {
        // Clear pending debounce timers immediately
        for (const [, deb] of incomingDebounceMap) clearTimeout(deb.timer);
        incomingDebounceMap.clear();
        logActivity('antiban', '🚨 FREIO DE EMERGÊNCIA ATIVADO! Todos os envios automáticos foram suspensos imediatamente.');
    } else {
        logActivity('antiban', '✅ Freio de Emergência desativado. Automação liberada com proteção Anti-Ban.');
    }
    res.json({ success: true, emergencyPaused: nextVal, antiBan: antiBan.getTelemetry() });
});

app.post('/api/antiban/blacklist', checkAuth, (req, res) => {
    const raw = String(req.body?.phone || req.body?.jid || '').trim();
    const reason = String(req.body?.reason || 'Bloqueado manualmente').trim();
    const digits = raw.replace(/\D/g, '');
    if (!digits || digits.length < 7) {
        return res.status(400).json({ error: 'Informe um número válido (ex: 258841234567).' });
    }
    const jid = raw.includes('@') ? raw : `${digits}@s.whatsapp.net`;
    antiBan.addToBlacklist(jid, reason);
    if (liveChats[jid]) {
        liveChats[jid].botStatus = 'paused';
        saveChats();
    }
    logActivity('antiban', `🚫 +${digits} adicionado à Lista de Não Perturbe (${reason}).`);
    res.json({ success: true, blacklist: antiBan.getConfig().blacklist });
});

app.delete('/api/antiban/blacklist/:jid', checkAuth, (req, res) => {
    antiBan.removeFromBlacklist(req.params.jid);
    logActivity('antiban', `✅ ${req.params.jid.split('@')[0]} removido da Lista de Não Perturbe.`);
    res.json({ success: true, blacklist: antiBan.getConfig().blacklist });
});

app.get('/api/dashboard', checkAuth, (req, res) => {
    const chats = Object.values(liveChats);
    const states = Object.values(userStates);
    const ab = antiBan.getTelemetry();

    const kpis = {
        totalContacts: chats.length,
        openChats: chats.filter(c => (c.status || 'open') === 'open').length,
        closedChats: chats.filter(c => c.status === 'closed').length,
        botActive: chats.filter(c => (c.botStatus || 'active') === 'active').length,
        humanTakeover: chats.filter(c => c.botStatus === 'paused').length,
        completedFlows: states.filter(s => s.status === 'completed').length,
        waitingReply: states.filter(s => s.status === 'waiting_reply').length,
        totalSteps: (botData.steps || []).length,
        msgsLastMinute: ab.counts.lastMinute,
        maxMsgsPerMinute: ab.limits.maxMsgsPerMinute,
        msgsLastHour: ab.counts.lastHour,
        maxMsgsPerHour: ab.limits.maxMsgsPerHour,
        sentToday: ab.counts.sentToday,
        maxMsgsPerDay: ab.limits.maxMsgsPerDay,
        newContactsToday: ab.counts.newContactsToday,
        maxNewContactsPerDay: ab.limits.maxNewContactsPerDay,
        activeLead: activeLeadJid ? activeLeadJid.split('@')[0] : null,
        queueLength: waitingLeadsQueue.length,
        uptimeSeconds: Math.floor(process.uptime())
    };

    res.json({
        success: true,
        kpis,
        antiBan: ab,
        logs: activityLogs.slice(0, 50)
    });
});

app.post('/api/pair-code', checkAuth, async (req, res) => {
    try {
        const rawPhone = String(req.body?.phone || '');
        const cleanPhone = rawPhone.replace(/\D/g, '');
        if (!cleanPhone || cleanPhone.length < 8 || cleanPhone.length > 15) {
            return res.status(400).json({ error: 'Digite o número completo com código do país (ex: 258841234567).' });
        }
        if (clientReady) {
            return res.status(400).json({ error: 'O WhatsApp já está conectado! Desconecte primeiro se quiser trocar de número.' });
        }

        // Always start a fresh, clean socket & auth dir so pairing never hits stale 408/401 creds
        logActivity('system', `Preparando sessão limpa para pareamento por número (+${cleanPhone})...`);
        cleanCloseSock();
        currentQR = '';
        initStatus = 'connecting';
        isInitializing = false;
        try { fs.rmSync(AUTH_DIR, { recursive: true, force: true }); } catch (e) {}

        await initWhatsApp();

        // Wait up to 15s for fresh socket handshake (first QR event confirms Noise handshake is open)
        for (let i = 0; i < 30; i++) {
            if (sock && (initStatus === 'waiting_qr' || currentQR)) break;
            await delay(500);
        }

        if (!sock || typeof sock.requestPairingCode !== 'function') {
            return res.status(503).json({ error: 'A conexão ainda está iniciando. Aguarde 3 segundos e tente novamente.' });
        }

        await delay(1500);
        const code = await sock.requestPairingCode(cleanPhone);
        const formatted = code && code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
        logActivity('system', `Código de 8 dígitos gerado (${formatted}) para +${cleanPhone}`);

        return res.json({ success: true, code: formatted, phone: '+' + cleanPhone });
    } catch (err) {
        logActivity('system', `Erro ao gerar código de pareamento: ${err?.message || err}`);
        return res.status(500).json({ error: `Não foi possível gerar o código agora (${err?.message || 'erro interno'}). Tente novamente em 3 segundos.` });
    }
});

app.get('/api/test-audio', checkAuth, async (req, res) => {
    const file = req.query.file || '';
    if (!file) return res.status(400).json({ error: 'Informe ?file=uploads/arquivo.ogg' });
    const fullPath = path.join(__dirname, file);
    try {
        const result = await convertToWhatsAppOpus(fullPath);
        res.json({ success: true, file, result, exists: fs.existsSync(result.path), size: fs.existsSync(result.path) ? fs.statSync(result.path).size : 0 });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/send-test-audio', checkAuth, async (req, res) => {
    try {
        if (!sock || !clientReady) return res.status(400).json({ error: 'WhatsApp não está conectado' });
        let jid = req.query.jid || connectedUser?.id;
        if (!jid) return res.status(400).json({ error: 'JID de destino não especificado' });
        const file = req.query.file || '';
        if (!file) return res.status(400).json({ error: 'Informe ?file=uploads/arquivo.ogg' });
        const fullPath = path.join(__dirname, file);
        const format = req.query.format || 'm4a';
        const isPtt = req.query.ptt === 'false' ? false : true;

        if (format === 'ptt') {
            const audioInfo = await convertToWhatsAppOpus(fullPath);
            const buf = antiBan.humanizeMediaBuffer(fs.readFileSync(audioInfo.path));
            const sent = await sock.sendMessage(jid, {
                audio: buf,
                mimetype: 'audio/ogg; codecs=opus',
                ptt: true,
                seconds: audioInfo.seconds > 0 ? audioInfo.seconds : undefined,
                waveform: generateWaveform()
            });
            res.json({ success: true, jid, format: 'ptt', ptt: true, duration: audioInfo.seconds, messageId: sent?.key?.id });
        } else {
            const targetFormat = format === 'mp3' ? 'mp3' : 'm4a';
            const audioInfo = await convertToUniversalAudio(fullPath, targetFormat);
            const buf = antiBan.humanizeMediaBuffer(fs.readFileSync(audioInfo.path));
            const sent = await sock.sendMessage(jid, {
                audio: buf,
                mimetype: targetFormat === 'm4a' ? 'audio/mp4' : 'audio/mpeg',
                ptt: isPtt,
                seconds: audioInfo.seconds > 0 ? audioInfo.seconds : undefined,
                waveform: generateWaveform()
            });
            res.json({ success: true, jid, format: targetFormat, ptt: isPtt, duration: audioInfo.seconds, messageId: sent?.key?.id });
        }
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/disconnect', checkAuth, async (req, res) => {
    try {
        logActivity('system', 'Usuário solicitou desconexão do WhatsApp.');
        clientReady = false;
        currentQR = '';
        connectedUser = null;
        initStatus = 'disconnected';
        initError = '';

        cleanCloseSock();
        try { fs.rmSync(AUTH_DIR, { recursive: true, force: true }); } catch (e) {}

        setTimeout(initWhatsApp, 2000);
        res.json({ success: true, message: 'Bot desconectado com sucesso.' });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/restart', checkAuth, async (req, res) => {
    try {
        logActivity('system', 'Reinicialização da sessão / geração de novo QR Code solicitada.');
        const wasReady = clientReady;
        clientReady = false;
        connectedUser = null;
        currentQR = '';
        initStatus = 'connecting';
        initError = '';
        consecutiveDisconnects = 0;

        cleanCloseSock();
        if (req.query.clean === 'true' || req.body?.clean === true || !wasReady) {
            try { fs.rmSync(AUTH_DIR, { recursive: true, force: true }); } catch (e) {}
        }
        setTimeout(initWhatsApp, 1000);
        res.json({ success: true, message: 'Gerando novo código QR...' });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/data', checkAuth, (req, res) => res.json(botData));

app.post('/api/save-steps', checkAuth, (req, res) => {
    const { steps } = req.body;
    if (Array.isArray(steps)) {
        botData.steps = steps;
        saveData();
        logActivity('flow', `Fluxo salvo com ${steps.length} bloco(s).`);
        res.json({ success: true, steps: botData.steps });
    } else {
        res.status(400).json({ error: 'Steps must be an array' });
    }
});

app.post('/api/upload', checkAuth, upload.single('file'), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    const relativePath = 'uploads/' + req.file.filename;
    const fullPath = path.join(__dirname, relativePath);

    const ext = path.extname(req.file.filename).toLowerCase();
    if (['.ogg', '.mp3', '.m4a', '.wav', '.aac', '.wma'].includes(ext)) {
        try { await convertToWhatsAppOpus(fullPath); } catch (e) {}
    }

    res.json({ success: true, path: relativePath, originalName: req.file.originalname });
});

app.get('/api/chats', checkAuth, (req, res) => {
    const chatList = Object.values(liveChats)
        .map(chat => {
            const st = userStates[chat.id];
            return {
                ...chat,
                tags: Array.isArray(chat.tags) ? chat.tags : [],
                notesCount: Array.isArray(chat.notes) ? chat.notes.length : 0,
                status: chat.status || 'open',
                blacklisted: antiBan.isBlacklisted(chat.id),
                flowState: st ? {
                    currentStepIndex: st.currentStepIndex,
                    status: st.status,
                    answersCount: Object.keys(st.answers || {}).length
                } : null
            };
        })
        .sort((a, b) => b.timestamp - a.timestamp);
    res.json({ success: true, chats: chatList });
});

app.get('/api/messages/:jid', checkAuth, (req, res) => {
    const jid = req.params.jid;
    const chat = liveChats[jid];
    if (chat) {
        chat.unread = 0;
        if (!Array.isArray(chat.tags)) chat.tags = [];
        if (!Array.isArray(chat.notes)) chat.notes = [];
        if (!chat.status) chat.status = 'open';
        saveChats();

        const st = userStates[jid];
        const safeState = st ? {
            currentStepIndex: st.currentStepIndex,
            status: st.status,
            lastActive: st.lastActive,
            answers: st.answers || {}
        } : null;

        res.json({ success: true, chat, blacklisted: antiBan.isBlacklisted(jid), flowState: safeState });
    } else {
        res.status(404).json({ error: 'Chat not found' });
    }
});

app.post('/api/reset-user/:jid', checkAuth, (req, res) => {
    const jid = req.params.jid;
    if (userStates[jid]?.waitTimeoutId) clearTimeout(userStates[jid].waitTimeoutId);
    delete userStates[jid];
    saveUserStates();
    releaseLeadFocus(jid);
    antiBan.removeFromBlacklist(jid);
    if (liveChats[jid]) {
        liveChats[jid].botStatus = 'active';
        liveChats[jid].status = 'open';
        saveChats();
    }
    logActivity('flow', `Fluxo reiniciado manualmente para ${jid.split('@')[0]}`);
    res.json({ success: true, message: 'Fluxo reiniciado com sucesso para este contato.' });
});

app.post('/api/send', checkAuth, async (req, res) => {
    const { jid, message, media } = req.body;
    if (!jid || (!message && !media)) {
        return res.status(400).json({ error: 'jid e mensagem ou mídia são obrigatórios' });
    }
    if (!sock || !clientReady) {
        return res.status(503).json({ error: 'WhatsApp não está conectado' });
    }

    try {
        await sendMediaPayloadRaw(jid, message || '', media || null, 'agent');
        logActivity('outgoing', `Atendente -> ${jid.split('@')[0]}: ${(message || '[Mídia]').slice(0, 60)}`);

        if (liveChats[jid]) {
            liveChats[jid].botStatus = 'paused';
            liveChats[jid].status = 'open';
            saveChats();
        }
        if (userStates[jid]) {
            userStates[jid].status = 'paused';
            saveUserStates();
        }
        releaseLeadFocus(jid);

        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/bot-toggle/:jid', checkAuth, (req, res) => {
    const jid = req.params.jid;
    if (!liveChats[jid]) return res.status(404).json({ error: 'Chat not found' });

    const current = liveChats[jid].botStatus || 'active';
    const nextStatus = current === 'active' ? 'paused' : 'active';
    liveChats[jid].botStatus = nextStatus;

    if (userStates[jid]) {
        userStates[jid].status = nextStatus === 'paused' ? 'paused' : 'running';
        saveUserStates();
    }
    if (nextStatus === 'paused') releaseLeadFocus(jid);
    saveChats();
    res.json({ success: true, botStatus: nextStatus });
});

app.post('/api/chats/:jid/note', checkAuth, (req, res) => {
    const jid = req.params.jid;
    const text = String(req.body?.text || '').trim();
    if (!liveChats[jid]) return res.status(404).json({ error: 'Chat not found' });
    if (!text) return res.status(400).json({ error: 'Texto da nota é obrigatório' });

    addInternalNote(jid, text, 'Atendente');
    res.json({ success: true, notes: liveChats[jid].notes });
});

app.post('/api/chats/:jid/tags', checkAuth, (req, res) => {
    const jid = req.params.jid;
    const tagName = String(req.body?.tag || '').trim();
    if (!liveChats[jid]) return res.status(404).json({ error: 'Chat not found' });
    if (!tagName) return res.status(400).json({ error: 'Nome da etiqueta é obrigatório' });

    if (!Array.isArray(liveChats[jid].tags)) liveChats[jid].tags = [];
    const idx = liveChats[jid].tags.indexOf(tagName);
    if (idx === -1) liveChats[jid].tags.push(tagName);
    else liveChats[jid].tags.splice(idx, 1);
    saveChats();
    res.json({ success: true, tags: liveChats[jid].tags });
});

app.post('/api/chats/:jid/status', checkAuth, (req, res) => {
    const jid = req.params.jid;
    const status = req.body?.status === 'closed' ? 'closed' : 'open';
    if (!liveChats[jid]) return res.status(404).json({ error: 'Chat not found' });

    liveChats[jid].status = status;
    saveChats();
    res.json({ success: true, status });
});

app.get('/api/tags', checkAuth, (req, res) => res.json({ success: true, tags: tagsCatalog }));

app.post('/api/tags', checkAuth, (req, res) => {
    const name = String(req.body?.name || '').trim();
    const color = String(req.body?.color || '#6C5CE7').trim();
    if (!name) return res.status(400).json({ error: 'Nome da etiqueta é obrigatório' });
    if (tagsCatalog.some(t => t.name.toLowerCase() === name.toLowerCase())) {
        return res.status(400).json({ error: 'Já existe uma etiqueta com este nome.' });
    }
    const newTag = { id: 't-' + Date.now(), name, color };
    tagsCatalog.push(newTag);
    saveTags();
    res.json({ success: true, tag: newTag, tags: tagsCatalog });
});

app.delete('/api/tags/:id', checkAuth, (req, res) => {
    tagsCatalog = tagsCatalog.filter(t => t.id !== req.params.id);
    saveTags();
    res.json({ success: true, tags: tagsCatalog });
});

app.get('/api/quick-replies', checkAuth, (req, res) => res.json({ success: true, quickReplies }));

app.post('/api/quick-replies', checkAuth, (req, res) => {
    const shortcut = String(req.body?.shortcut || '').replace(/^\/+/, '').trim().toLowerCase();
    const title = String(req.body?.title || '').trim();
    const text = String(req.body?.text || '').trim();
    if (!shortcut || !text) return res.status(400).json({ error: 'Atalho e texto são obrigatórios.' });
    const item = { id: 'qr-' + Date.now(), shortcut, title: title || '/' + shortcut, text };
    quickReplies.push(item);
    saveQuickReplies();
    res.json({ success: true, quickReply: item, quickReplies });
});

app.delete('/api/quick-replies/:id', checkAuth, (req, res) => {
    quickReplies = quickReplies.filter(q => q.id !== req.params.id);
    saveQuickReplies();
    res.json({ success: true, quickReplies });
});

// SMS-Activate Virtual Number Integrations
function getSmsActivateKey() {
    if (process.env.SMS_ACTIVATE_KEY) return process.env.SMS_ACTIVATE_KEY;
    if (fs.existsSync(CONFIG_FILE)) {
        try {
            const config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8'));
            return config.SMS_ACTIVATE_KEY;
        } catch (e) {}
    }
    return null;
}

function smsApiRequest(url) {
    return new Promise((resolve, reject) => {
        https.get(url, (res) => {
            let data = '';
            res.on('data', (chunk) => data += chunk);
            res.on('end', () => resolve(data.trim()));
        }).on('error', (err) => reject(err));
    });
}

app.get('/api/virtual-numbers/status', checkAuth, async (req, res) => {
    const apiKey = getSmsActivateKey();
    if (!apiKey || apiKey === 'YOUR_API_KEY_HERE') {
        return res.json({ success: false, hasKey: false, error: 'Chave API não configurada.' });
    }
    try {
        const url = `https://api.sms-activate.org/stubs/handler_api.php?api_key=${apiKey}&action=getBalance`;
        const response = await smsApiRequest(url);
        if (response.startsWith('ACCESS_BALANCE:')) {
            const balance = parseFloat(response.split(':')[1]);
            const maskedKey = apiKey.substring(0, 4) + '...' + apiKey.substring(apiKey.length - 4);
            return res.json({ success: true, hasKey: true, apiKey: maskedKey, balance });
        }
        res.json({ success: false, hasKey: true, error: response });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/ping', (req, res) => {
    res.json({ ok: true, ready: clientReady, status: initStatus, uptime: Math.floor(process.uptime()) });
});

function startAntiSleep() {
    const url = process.env.RENDER_EXTERNAL_URL;
    if (url) {
        setInterval(() => {
            https.get(`${url}/api/ping`, (res) => res.resume()).on('error', () => {});
        }, 4 * 60 * 1000);
    }
}

process.on('uncaughtException', (err) => {
    console.error('[Process UncaughtException]:', err?.message || err);
});
process.on('unhandledRejection', (reason) => {
    console.error('[Process UnhandledRejection]:', reason?.message || reason);
});

const PORT = process.env.PORT || 3000;
const HOST = '0.0.0.0';

app.listen(PORT, HOST, () => {
    logActivity('system', `Umbler Talk Bot Server (Fortaleza Anti-Ban 16 Camadas) rodando em http://${HOST}:${PORT}`);
    initWhatsApp();
    startAntiSleep();
});
