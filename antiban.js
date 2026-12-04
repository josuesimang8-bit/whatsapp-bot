const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CONFIG_PATH = path.join(__dirname, 'antiban_config.json');
const STATS_PATH = path.join(__dirname, 'antiban_stats.json');

const PROFILE_PRESETS = {
    warmup: {
        label: '🌱 Modo Aquecimento (Chip Novo 14 dias)',
        autoWarmup: true,
        maxMsgsPerMinute: 2,
        maxMsgsPerHour: 25,
        maxMsgsPerDay: 60,
        maxNewContactsPerDay: 15,
        debounceMsMin: 5500,
        debounceMsMax: 8500,
        coffeeBreakEnabled: true,
        coffeeBreakEveryMin: 8,
        coffeeBreakEveryMax: 12,
        coffeeBreakSecMin: 180,
        coffeeBreakSecMax: 360,
        leadSwitchSecMin: 20,
        leadSwitchSecMax: 38,
        sleepScheduleEnabled: true,
        activeStartHour: 8,
        activeEndHour: 21
    },
    maximum: {
        label: '🛡️ Blindagem Máxima (200+ Leads/Dia)',
        autoWarmup: false,
        maxMsgsPerMinute: 8,
        maxMsgsPerHour: 240,
        maxMsgsPerDay: 2500,
        maxNewContactsPerDay: 350,
        debounceMsMin: 2000,
        debounceMsMax: 3500,
        coffeeBreakEnabled: true,
        coffeeBreakEveryMin: 35,
        coffeeBreakEveryMax: 50,
        coffeeBreakSecMin: 25,
        coffeeBreakSecMax: 55,
        leadSwitchSecMin: 4,
        leadSwitchSecMax: 9,
        sleepScheduleEnabled: false,
        activeStartHour: 7,
        activeEndHour: 23
    },
    balanced: {
        label: '⚖️ Alto Volume (Chip Maturado >30 dias)',
        autoWarmup: false,
        maxMsgsPerMinute: 10,
        maxMsgsPerHour: 320,
        maxMsgsPerDay: 3500,
        maxNewContactsPerDay: 500,
        debounceMsMin: 1800,
        debounceMsMax: 2800,
        coffeeBreakEnabled: true,
        coffeeBreakEveryMin: 45,
        coffeeBreakEveryMax: 60,
        coffeeBreakSecMin: 20,
        coffeeBreakSecMax: 45,
        leadSwitchSecMin: 3,
        leadSwitchSecMax: 7,
        sleepScheduleEnabled: false,
        activeStartHour: 7,
        activeEndHour: 23
    }
};

const DEFAULT_CONFIG = {
    profile: 'maximum',
    emergencyPaused: false,
    autoWarmup: false,
    chipStartDate: new Date().toISOString().slice(0, 10),
    maxMsgsPerMinute: 8,
    maxMsgsPerHour: 240,
    maxMsgsPerDay: 2500,
    maxNewContactsPerDay: 350,
    debounceEnabled: true,
    debounceMsMin: 2000,
    debounceMsMax: 3500,
    coffeeBreakEnabled: true,
    coffeeBreakEveryMin: 35,
    coffeeBreakEveryMax: 50,
    coffeeBreakSecMin: 25,
    coffeeBreakSecMax: 55,
    leadSwitchSecMin: 4,
    leadSwitchSecMax: 9,
    sleepScheduleEnabled: false,
    activeStartHour: 7,
    activeEndHour: 23,
    antiReportAutoBlacklist: true,
    botLoopGuardEnabled: true,
    spintaxEnabled: true,
    zeroWidthEnabled: true,
    mediaSaltEnabled: true,
    blacklist: [] // array of { jid, phone, reason, timestamp }
};

function getTodayKey() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ==================== GAUSSIAN HUMAN RANDOMNESS ====================
// Box-Muller transform produces a bell curve like real human reaction times
function gaussianRandom() {
    let u = 0, v = 0;
    while (u === 0) u = Math.random();
    while (v === 0) v = Math.random();
    const num = Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
    return Math.min(1, Math.max(0, num / 6 + 0.5));
}

function gaussianInt(min, max) {
    if (max <= min) return Math.round(min);
    return Math.round(min + gaussianRandom() * (max - min));
}

function randomInt(min, max) {
    return Math.floor(Math.random() * (max - min + 1)) + min;
}

// ==================== PERSISTENCE ====================
let config = { ...DEFAULT_CONFIG };
let stats = {
    date: getTodayKey(),
    sentToday: 0,
    newContactsToday: [],
    knownContacts: [],
    sentTimestamps: [], // ms timestamps within last 60 min
    messagesSinceBreak: 0,
    nextBreakThreshold: 42,
    breakUntil: 0,
    antiReportTriggers: 0,
    botLoopsBlocked: 0,
    totalSentAllTime: 0
};

function loadAntiBanState() {
    if (fs.existsSync(CONFIG_PATH)) {
        try {
            const loaded = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'));
            config = { ...DEFAULT_CONFIG, ...loaded };
            if (!Array.isArray(config.blacklist)) config.blacklist = [];
        } catch (e) {
            config = { ...DEFAULT_CONFIG };
        }
    } else {
        saveConfig();
    }

    if (fs.existsSync(STATS_PATH)) {
        try {
            const loaded = JSON.parse(fs.readFileSync(STATS_PATH, 'utf-8'));
            stats = { ...stats, ...loaded };
        } catch (e) {}
    }
    rolloverDailyStatsIfNeeded();
}

function saveConfig() {
    try {
        fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
    } catch (e) {}
}

function saveStats() {
    try {
        fs.writeFileSync(STATS_PATH, JSON.stringify(stats, null, 2));
    } catch (e) {}
}

function rolloverDailyStatsIfNeeded() {
    const today = getTodayKey();
    if (stats.date !== today) {
        stats.date = today;
        stats.sentToday = 0;
        stats.newContactsToday = [];
        stats.messagesSinceBreak = 0;
        stats.breakUntil = 0;
        saveStats();
    }
    const cutoff = Date.now() - 3600000;
    stats.sentTimestamps = (stats.sentTimestamps || []).filter(ts => ts > cutoff);
}

loadAntiBanState();

// ==================== WARM-UP CALCULATOR ====================
function getWarmupDay() {
    const start = new Date(config.chipStartDate || getTodayKey());
    const now = new Date(getTodayKey());
    const diffDays = Math.floor((now - start) / 86400000);
    return Math.max(1, diffDays + 1);
}

function getEffectiveLimits() {
    if (config.autoWarmup || config.profile === 'warmup') {
        const day = getWarmupDay();
        if (day <= 2) {
            return { warmupDay: day, stage: 'Fase 1 (Dias 1-2)', maxMsgsPerMinute: 2, maxMsgsPerHour: 20, maxMsgsPerDay: 60, maxNewContactsPerDay: 15 };
        } else if (day <= 5) {
            return { warmupDay: day, stage: 'Fase 2 (Dias 3-5)', maxMsgsPerMinute: 3, maxMsgsPerHour: 35, maxMsgsPerDay: 120, maxNewContactsPerDay: 35 };
        } else if (day <= 10) {
            return { warmupDay: day, stage: 'Fase 3 (Dias 6-10)', maxMsgsPerMinute: 3, maxMsgsPerHour: 55, maxMsgsPerDay: 220, maxNewContactsPerDay: 70 };
        } else {
            return { warmupDay: day, stage: 'Fase 4 (Dia 11+ Maturado)', maxMsgsPerMinute: 4, maxMsgsPerHour: 80, maxMsgsPerDay: 350, maxNewContactsPerDay: 120 };
        }
    }
    return {
        warmupDay: getWarmupDay(),
        stage: PROFILE_PRESETS[config.profile]?.label || 'Personalizado',
        maxMsgsPerMinute: Number(config.maxMsgsPerMinute) || 3,
        maxMsgsPerHour: Number(config.maxMsgsPerHour) || 45,
        maxMsgsPerDay: Number(config.maxMsgsPerDay) || 200,
        maxNewContactsPerDay: Number(config.maxNewContactsPerDay) || 60
    };
}

// ==================== CONTENT POLYMORPHISM (SPINTAX + ZERO-WIDTH + MEDIA SALT) ====================
// Resolves {Olá|Oi|Opa} spintax while preserving {nome} and {telefone} variables
function resolveSpintax(text) {
    if (!text || typeof text !== 'string' || !config.spintaxEnabled) return text;
    let result = text;
    const spintaxRegex = /\{([^{}]*\|[^{}]*)\}/g;
    let safety = 0;
    while (spintaxRegex.test(result) && safety < 10) {
        result = result.replace(spintaxRegex, (_, group) => {
            const choices = group.split('|');
            return choices[randomInt(0, choices.length - 1)];
        });
        safety++;
    }
    return result;
}

const ZERO_WIDTH_CHARS = ['\u200B', '\u200C', '\u200D', '\uFEFF'];
function humanizeText(text) {
    if (!text || typeof text !== 'string') return text;
    let processed = resolveSpintax(text);
    if (!config.zeroWidthEnabled) return processed;

    const words = processed.split(' ');
    if (words.length <= 1) {
        return processed + ZERO_WIDTH_CHARS[randomInt(0, ZERO_WIDTH_CHARS.length - 1)];
    }
    const insertions = randomInt(2, Math.min(6, words.length));
    for (let i = 0; i < insertions; i++) {
        const idx = randomInt(0, words.length - 1);
        const zw = ZERO_WIDTH_CHARS[randomInt(0, ZERO_WIDTH_CHARS.length - 1)];
        words[idx] = words[idx] + zw;
    }
    return words.join(' ');
}

function humanizeMediaBuffer(buffer) {
    if (!Buffer.isBuffer(buffer) || !config.mediaSaltEnabled) return buffer;
    const salt = crypto.randomBytes(randomInt(8, 28));
    return Buffer.concat([buffer, salt]);
}

// ==================== ANTI-REPORT & OPT-OUT SHIELD (LAYER 11) ====================
const HOSTILE_AND_OPTOUT_TERMS = [
    // Acusações / Golpe / Burla
    'burla', 'burlador', 'burladores', 'golpe', 'golpista', 'aldrab', 'aldrabao',
    'ladrao', 'ladrão', 'ladroes', 'roubo', 'roubar', 'devolv', 'estelionato',
    'fraude', 'fraudulento', 'fake', 'falso', 'mentira', 'mentiroso', 'enganar', 'engano',
    'policia', 'polícia', 'cadeia', 'queixa', 'processo', 'procon', 'denunciar', 'denuncia', 'denunciei',
    'reportar', 'reportei', 'bloquear', 'bloqueado', 'spam', 'lixo',
    // Insultos
    'puta', 'merda', 'caralho', 'foda', 'porra', 'desgraca', 'macaco', 'macacu', 'idiota', 'palhaco',
    // Recusa explícita / Opt-out
    'nao quero', 'não quero', 'ja nao quero', 'já não quero', 'cancela', 'cancelar',
    'deixa pra la', 'deixa para la', 'nao tenho interesse', 'sem interesse',
    'pare de mandar', 'para de mandar', 'nao me mande', 'não me mande', 'nao mande mais',
    'tira meu numero', 'remover meu numero', 'numero errado', 'número errado',
    'me esquece', 'chega', 'sair da lista', 'descadastrar',
    // OTP / Sistemas automatizados
    'codigo de confirmacao', 'codigo de verificacao', 'confirmacao do facebook',
    'confirmation code', 'security code', 'verification code', 'whatsapp code', 'seu codigo', 'your code'
];

function detectHostileOrOptOut(text) {
    if (!text || typeof text !== 'string') return { matched: false, term: null };
    const norm = text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
    if (norm === 'stop' || norm === 'sair' || norm === 'parar' || norm === 'pare') {
        return { matched: true, term: norm };
    }
    for (const term of HOSTILE_AND_OPTOUT_TERMS) {
        const normTerm = term.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        if (norm.includes(normTerm)) {
            return { matched: true, term };
        }
    }
    return { matched: false, term: null };
}

// ==================== BLACKLIST / DO-NOT-DISTURB ====================
function isBlacklisted(jid) {
    return (config.blacklist || []).some(item => item.jid === jid);
}

function addToBlacklist(jid, reason = 'Manual') {
    if (isBlacklisted(jid)) return;
    config.blacklist.push({
        jid,
        phone: '+' + String(jid || '').split('@')[0],
        reason,
        timestamp: Date.now()
    });
    saveConfig();
}

function removeFromBlacklist(jid) {
    config.blacklist = (config.blacklist || []).filter(item => item.jid !== jid);
    saveConfig();
}

// ==================== BOT-LOOP / FLOOD GUARD ====================
const incomingBurstMap = new Map(); // jid -> [timestamps]
function checkIncomingBotLoop(jid) {
    if (!config.botLoopGuardEnabled) return false;
    const now = Date.now();
    const arr = (incomingBurstMap.get(jid) || []).filter(ts => now - ts < 12000);
    arr.push(now);
    incomingBurstMap.set(jid, arr);
    // 6+ messages in 12 seconds from same JID = probable bot loop or spam burst
    if (arr.length >= 6) {
        stats.botLoopsBlocked = (stats.botLoopsBlocked || 0) + 1;
        saveStats();
        return true;
    }
    return false;
}

// ==================== ACTIVE HOURS / SLEEP SCHEDULE ====================
function isWithinActiveHours() {
    if (!config.sleepScheduleEnabled) return true;
    const hour = new Date().getHours();
    const start = Number(config.activeStartHour ?? 7);
    const end = Number(config.activeEndHour ?? 23);
    if (start <= end) {
        return hour >= start && hour < end;
    }
    return hour >= start || hour < end;
}

// ==================== MULTI-WINDOW QUOTA & COFFEE BREAK CHECK ====================
function getWindowCounts() {
    rolloverDailyStatsIfNeeded();
    const now = Date.now();
    const lastMinute = stats.sentTimestamps.filter(ts => now - ts <= 60000).length;
    const lastHour = stats.sentTimestamps.filter(ts => now - ts <= 3600000).length;
    return {
        lastMinute,
        lastHour,
        sentToday: stats.sentToday,
        newContactsToday: (stats.newContactsToday || []).length
    };
}

function canSendAutomatedMessage(jid) {
    rolloverDailyStatsIfNeeded();
    if (config.emergencyPaused) {
        return { allowed: false, reason: 'emergency_pause', message: 'Freio de Emergência ativado.' };
    }
    if (isBlacklisted(jid)) {
        return { allowed: false, reason: 'blacklisted', message: 'Contato está na Lista de Não Perturbe.' };
    }
    if (!isWithinActiveHours()) {
        return { allowed: false, reason: 'sleep_schedule', message: `Fora do horário comercial (${config.activeStartHour}h–${config.activeEndHour}h).` };
    }

    const limits = getEffectiveLimits();
    const counts = getWindowCounts();

    if (counts.sentToday >= limits.maxMsgsPerDay) {
        return { allowed: false, reason: 'daily_limit', message: `Limite diário atingido (${counts.sentToday}/${limits.maxMsgsPerDay} msgs).` };
    }

    const isKnown = (stats.knownContacts || []).includes(jid);
    const isAlreadyToday = (stats.newContactsToday || []).includes(jid);
    if (!isKnown && !isAlreadyToday && counts.newContactsToday >= limits.maxNewContactsPerDay) {
        return { allowed: false, reason: 'daily_new_contacts_limit', message: `Limite diário de novos contatos atingido (${counts.newContactsToday}/${limits.maxNewContactsPerDay}).` };
    }

    return { allowed: true, reason: 'ok', limits, counts };
}

function getRequiredCooldownMs() {
    rolloverDailyStatsIfNeeded();
    const now = Date.now();
    const limits = getEffectiveLimits();

    // 1. Coffee Break active?
    if (config.coffeeBreakEnabled && stats.breakUntil && now < stats.breakUntil) {
        return { waitMs: stats.breakUntil - now, reason: 'coffee_break' };
    }

    // 2. Hourly limit check
    const hourTimestamps = stats.sentTimestamps.filter(ts => now - ts <= 3600000);
    if (hourTimestamps.length >= limits.maxMsgsPerHour) {
        const oldestHour = hourTimestamps[0];
        const waitMs = Math.max(3600000 - (now - oldestHour), 15000) + gaussianInt(5000, 15000);
        return { waitMs, reason: 'hourly_limit' };
    }

    // 3. Per-minute limit check
    const minTimestamps = stats.sentTimestamps.filter(ts => now - ts <= 60000);
    if (minTimestamps.length >= limits.maxMsgsPerMinute) {
        const oldestMin = minTimestamps[0];
        const waitMs = Math.max(60000 - (now - oldestMin), 2000) + gaussianInt(2000, 4500);
        return { waitMs, reason: 'minute_limit' };
    }

    return { waitMs: 0, reason: 'ok' };
}

function recordSuccessfulOutgoing(jid) {
    rolloverDailyStatsIfNeeded();
    const now = Date.now();
    stats.sentTimestamps.push(now);
    stats.sentToday = (stats.sentToday || 0) + 1;
    stats.totalSentAllTime = (stats.totalSentAllTime || 0) + 1;
    stats.messagesSinceBreak = (stats.messagesSinceBreak || 0) + 1;

    if (!stats.knownContacts.includes(jid)) {
        stats.knownContacts.push(jid);
        if (!stats.newContactsToday.includes(jid)) {
            stats.newContactsToday.push(jid);
        }
        if (stats.knownContacts.length > 5000) stats.knownContacts.shift();
    }

    let triggeredBreakSec = 0;
    if (config.coffeeBreakEnabled && stats.messagesSinceBreak >= (stats.nextBreakThreshold || 14)) {
        const breakSec = gaussianInt(config.coffeeBreakSecMin || 120, config.coffeeBreakSecMax || 240);
        stats.breakUntil = now + breakSec * 1000;
        stats.messagesSinceBreak = 0;
        stats.nextBreakThreshold = randomInt(config.coffeeBreakEveryMin || 12, config.coffeeBreakEveryMax || 18);
        triggeredBreakSec = breakSec;
    }

    saveStats();
    return { triggeredBreakSec };
}

function recordAntiReportTrigger() {
    stats.antiReportTriggers = (stats.antiReportTriggers || 0) + 1;
    saveStats();
}

// ==================== CONFIGURATION & HEALTH SCORE ====================
function applyProfile(profileName) {
    const preset = PROFILE_PRESETS[profileName];
    if (!preset) return false;
    config = {
        ...config,
        profile: profileName,
        autoWarmup: preset.autoWarmup,
        maxMsgsPerMinute: preset.maxMsgsPerMinute,
        maxMsgsPerHour: preset.maxMsgsPerHour,
        maxMsgsPerDay: preset.maxMsgsPerDay,
        maxNewContactsPerDay: preset.maxNewContactsPerDay,
        debounceMsMin: preset.debounceMsMin,
        debounceMsMax: preset.debounceMsMax,
        coffeeBreakEnabled: preset.coffeeBreakEnabled,
        coffeeBreakEveryMin: preset.coffeeBreakEveryMin,
        coffeeBreakEveryMax: preset.coffeeBreakEveryMax,
        coffeeBreakSecMin: preset.coffeeBreakSecMin,
        coffeeBreakSecMax: preset.coffeeBreakSecMax,
        leadSwitchSecMin: preset.leadSwitchSecMin,
        leadSwitchSecMax: preset.leadSwitchSecMax,
        sleepScheduleEnabled: preset.sleepScheduleEnabled,
        activeStartHour: preset.activeStartHour,
        activeEndHour: preset.activeEndHour
    };
    saveConfig();
    return true;
}

function updateConfig(patch) {
    if (patch.profile && patch.profile !== config.profile && PROFILE_PRESETS[patch.profile] && patch._applyPreset !== false) {
        applyProfile(patch.profile);
    }
    const allowedKeys = [
        'emergencyPaused', 'autoWarmup', 'chipStartDate',
        'maxMsgsPerMinute', 'maxMsgsPerHour', 'maxMsgsPerDay', 'maxNewContactsPerDay',
        'debounceEnabled', 'debounceMsMin', 'debounceMsMax',
        'coffeeBreakEnabled', 'coffeeBreakEveryMin', 'coffeeBreakEveryMax', 'coffeeBreakSecMin', 'coffeeBreakSecMax',
        'leadSwitchSecMin', 'leadSwitchSecMax',
        'sleepScheduleEnabled', 'activeStartHour', 'activeEndHour',
        'antiReportAutoBlacklist', 'botLoopGuardEnabled',
        'spintaxEnabled', 'zeroWidthEnabled', 'mediaSaltEnabled'
    ];
    for (const k of allowedKeys) {
        if (patch[k] !== undefined) {
            config[k] = patch[k];
        }
    }
    saveConfig();
    return config;
}

function computeSafetyScore() {
    let score = 52; // base Baileys core layers (1,2,3,9,10,12,14,15)
    if (config.zeroWidthEnabled && config.mediaSaltEnabled) score += 8;
    if (config.spintaxEnabled) score += 6;
    if (config.debounceEnabled) score += 8;
    if (config.coffeeBreakEnabled) score += 8;
    if (config.antiReportAutoBlacklist) score += 6;
    if (config.botLoopGuardEnabled) score += 4;
    if (config.sleepScheduleEnabled) score += 4;
    const limits = getEffectiveLimits();
    if (limits.maxMsgsPerMinute <= 3 && limits.maxMsgsPerDay <= 220) score += 4;
    return Math.min(100, score);
}

function getTelemetry() {
    rolloverDailyStatsIfNeeded();
    const limits = getEffectiveLimits();
    const counts = getWindowCounts();
    const now = Date.now();
    const breakRemainingSec = (stats.breakUntil && now < stats.breakUntil)
        ? Math.ceil((stats.breakUntil - now) / 1000)
        : 0;

    return {
        active: !config.emergencyPaused,
        layers: 16,
        safetyScore: computeSafetyScore(),
        profile: config.profile,
        profileLabel: PROFILE_PRESETS[config.profile]?.label || 'Personalizado',
        emergencyPaused: config.emergencyPaused,
        withinActiveHours: isWithinActiveHours(),
        warmupDay: limits.warmupDay,
        warmupStage: limits.stage,
        limits,
        counts,
        messagesUntilBreak: Math.max(0, (stats.nextBreakThreshold || 14) - (stats.messagesSinceBreak || 0)),
        breakRemainingSec,
        antiReportTriggers: stats.antiReportTriggers || 0,
        botLoopsBlocked: stats.botLoopsBlocked || 0,
        blacklistCount: (config.blacklist || []).length,
        totalSentAllTime: stats.totalSentAllTime || 0,
        config,
        presets: Object.keys(PROFILE_PRESETS).map(k => ({ id: k, label: PROFILE_PRESETS[k].label }))
    };
}

module.exports = {
    PROFILE_PRESETS,
    gaussianInt,
    randomInt,
    resolveSpintax,
    humanizeText,
    humanizeMediaBuffer,
    detectHostileOrOptOut,
    isBlacklisted,
    addToBlacklist,
    removeFromBlacklist,
    checkIncomingBotLoop,
    isWithinActiveHours,
    getEffectiveLimits,
    getWindowCounts,
    canSendAutomatedMessage,
    getRequiredCooldownMs,
    recordSuccessfulOutgoing,
    recordAntiReportTrigger,
    applyProfile,
    updateConfig,
    getConfig: () => config,
    getTelemetry
};
