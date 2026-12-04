// ==================== AUTH FETCH INTERCEPTOR ====================
const originalFetch = window.fetch;
window.fetch = async function(url, options = {}) {
    options = options || {};
    options.headers = options.headers || {};
    const token = localStorage.getItem('utalk_auth_token');

    if (typeof url === 'string' && url.startsWith('/api/') && token) {
        if (options.headers instanceof Headers) {
            options.headers.set('x-access-token', token);
        } else if (Array.isArray(options.headers)) {
            options.headers.push(['x-access-token', token]);
        } else {
            options.headers['x-access-token'] = token;
        }
    }

    const res = await originalFetch(url, options);
    if (res.status === 401 && typeof url === 'string' && url.startsWith('/api/')) {
        showLockScreen();
    }
    return res;
};

// ==================== STATE ====================
let currentTab = 'flow';
let steps = [];
let allChats = [];
let activeChatJid = null;
let chatFilter = 'all';

// Simulator state
let simStepIdx = 0;
let simStatus = 'idle';
let simTimer = null;

// ==================== UTILITIES ====================
function escapeHtml(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function showToast(msg) {
    const toast = document.getElementById('toast');
    toast.innerText = msg;
    toast.style.display = 'block';
    clearTimeout(window.__toastTimer);
    window.__toastTimer = setTimeout(() => { toast.style.display = 'none'; }, 3200);
}

// ==================== LOCK SCREEN ====================
function showLockScreen() {
    const overlay = document.getElementById('lockScreenOverlay');
    if (overlay) {
        overlay.style.display = 'flex';
        const pinInput = document.getElementById('pinInput');
        if (pinInput) {
            pinInput.value = '';
            setTimeout(() => pinInput.focus(), 120);
        }
    }
}

function hideLockScreen() {
    const overlay = document.getElementById('lockScreenOverlay');
    if (overlay) overlay.style.display = 'none';
}

function lockPanel() {
    localStorage.removeItem('utalk_auth_token');
    showLockScreen();
    showToast('Painel bloqueado por segurança.');
}

async function verifyPin() {
    const pinInput = document.getElementById('pinInput');
    const errorMsg = document.getElementById('pinErrorMsg');
    const btn = document.getElementById('unlockBtn');
    const pin = pinInput.value.trim();

    if (!pin) {
        errorMsg.innerText = 'Digite o PIN de segurança.';
        errorMsg.style.display = 'block';
        return;
    }

    btn.disabled = true;
    btn.innerText = 'Verificando...';
    errorMsg.style.display = 'none';

    try {
        const res = await originalFetch('/api/verify-pin', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pin })
        });
        const data = await res.json();

        if (res.ok && data.success && data.token) {
            localStorage.setItem('utalk_auth_token', data.token);
            hideLockScreen();
            showToast('Painel desbloqueado com sucesso!');
            bootstrapApp();
        } else {
            errorMsg.innerText = data.error || 'PIN incorreto. Tente novamente.';
            errorMsg.style.display = 'block';
            pinInput.value = '';
            pinInput.focus();
            const card = document.querySelector('.lock-card');
            if (card) {
                card.classList.remove('shake');
                void card.offsetWidth;
                card.classList.add('shake');
            }
        }
    } catch (e) {
        errorMsg.innerText = 'Erro ao contactar o servidor.';
        errorMsg.style.display = 'block';
    } finally {
        btn.disabled = false;
        btn.innerText = '🔓 Desbloquear Painel';
    }
}

// ==================== NAVIGATION ====================
const TAB_META = {
    flow: ['Construtor de Fluxos', 'Monte a sequência automática de mensagens, perguntas e pausas'],
    chat: ['Chat ao Vivo', 'Atendimento em tempo real com opção de assumir a conversa'],
    connect: ['Conexão WhatsApp', 'Conecte via Código de 8 Dígitos ou QR Code com Fortaleza Anti-Ban 16 Camadas']
};

function switchNav(tab) {
    currentTab = tab;
    document.querySelectorAll('.nav-item').forEach(el => el.classList.remove('active'));
    document.querySelectorAll('.content-panel').forEach(el => el.classList.remove('active'));

    const navItem = document.getElementById('nav-' + tab);
    const panel = document.getElementById('panel-' + tab);
    if (navItem) navItem.classList.add('active');
    if (panel) panel.classList.add('active');

    const [title, sub] = TAB_META[tab] || ['Umbler Talk', ''];
    document.getElementById('pageTitle').innerText = title;
    document.getElementById('pageSubtitle').innerText = sub;

    const isFlow = tab === 'flow';
    document.getElementById('saveFlowBtn').style.display = isFlow ? 'inline-flex' : 'none';
    document.getElementById('simToggleBtn').style.display = isFlow ? 'inline-flex' : 'none';

    if (tab === 'flow') loadFlow();
    if (tab === 'chat') loadChats();
}

// ==================== EMERGENCY BRAKE ====================
function updateEmergencyUI(isPaused) {
    const topBtn = document.getElementById('emergencyBtn');
    if (topBtn) {
        topBtn.innerText = isPaused ? '▶️ Retomar Bot' : '🚨 Freio de Emergência';
        topBtn.className = isPaused ? 'btn btn-success btn-sm' : 'btn btn-danger btn-sm';
    }
    const pill = document.getElementById('sideShieldPill');
    if (pill) {
        pill.innerText = isPaused ? '🚨 PAUSADO' : '🛡️ 16 Camadas';
        pill.style.background = isPaused ? 'rgba(239,68,68,0.22)' : 'rgba(16,185,129,0.15)';
        pill.style.color = isPaused ? '#FCA5A5' : '#34D399';
    }
}

async function toggleEmergencyBrake() {
    try {
        const res = await fetch('/api/antiban/emergency', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}'
        });
        const data = await res.json();
        if (data.success) {
            updateEmergencyUI(data.emergencyPaused);
            showToast(data.emergencyPaused ? '🚨 Freio de Emergência ATIVADO! Envios pausados.' : '✅ Automação retomada com proteção Anti-Ban.');
        }
    } catch (e) {
        showToast('Erro ao acionar freio de emergência.');
    }
}

// ==================== WHATSAPP STATUS & CONNECTION ====================
async function checkStatus() {
    try {
        const res = await fetch('/api/status');
        const data = await res.json();

        const sideDot = document.getElementById('sideDot');
        const sideText = document.getElementById('sideStatusText');
        const sidePhone = document.getElementById('sidePhone');
        const unreadBadge = document.getElementById('unreadBadge');

        if (data.locked) {
            showLockScreen();
            sideDot.className = 'status-dot';
            sideText.innerText = 'Bloqueado';
            sidePhone.innerText = 'Acesso Restrito';
            setTimeout(checkStatus, 3000);
            return;
        }

        if (unreadBadge) {
            if (data.totalUnread > 0) {
                unreadBadge.innerText = data.totalUnread;
                unreadBadge.style.display = 'inline-block';
            } else {
                unreadBadge.style.display = 'none';
            }
        }

        if (data.antiBan) {
            updateEmergencyUI(data.antiBan.emergencyPaused);
        }

        const qrBox = document.getElementById('qrBox');
        const connectedBox = document.getElementById('connectedBox');
        const qrImg = document.getElementById('qrImg');
        const qrLoading = document.getElementById('qrLoading');
        const qrLoadingText = document.getElementById('qrLoadingText');

        if (data.ready) {
            sideDot.className = 'status-dot online';
            sideText.innerText = 'Conectado';
            sidePhone.innerText = data.user ? (data.user.phone || data.user.name) : 'WhatsApp Web';
            if (qrBox) qrBox.style.display = 'none';
            if (connectedBox) {
                connectedBox.style.display = 'block';
                document.getElementById('connectedPhoneDisplay').innerText = data.user ? data.user.phone : 'Conectado';
            }
        } else {
            if (connectedBox) connectedBox.style.display = 'none';
            if (qrBox) qrBox.style.display = 'block';

            if (data.status === 'waiting_qr' && data.qr) {
                sideDot.className = 'status-dot waiting';
                sideText.innerText = 'Aguardando QR';
                if (qrLoading) qrLoading.style.display = 'none';
                if (qrImg) {
                    qrImg.style.display = 'block';
                    if (qrImg.src !== data.qr) qrImg.src = data.qr;
                }
            } else {
                sideDot.className = 'status-dot';
                sideText.innerText = data.status === 'connecting' ? 'Gerando QR...' : 'Desconectado';
                if (qrImg) qrImg.style.display = 'none';
                if (qrLoading) {
                    qrLoading.style.display = 'block';
                    qrLoadingText.innerText = data.status === 'connecting'
                        ? 'Estabelecendo conexão e gerando QR Code...'
                        : 'Desconectado. Clique abaixo para gerar novo QR Code.';
                }
            }
        }
    } catch (e) {
        console.error('Status poll error:', e);
    }
    setTimeout(checkStatus, 3000);
}

async function requestPairCode() {
    const input = document.getElementById('pairPhoneInput');
    const btn = document.getElementById('pairCodeBtn');
    const resultBox = document.getElementById('pairCodeResultBox');
    const codeText = document.getElementById('pairCodeText');
    const phone = (input?.value || '').trim();

    if (!phone) {
        showToast('Digite o número com código do país (ex: 258841234567)');
        input?.focus();
        return;
    }

    btn.disabled = true;
    btn.innerText = '⏳ Gerando...';

    try {
        const res = await fetch('/api/pair-code', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ phone })
        });
        const data = await res.json();
        if (res.ok && data.success && data.code) {
            codeText.innerText = data.code;
            resultBox.style.display = 'block';
            showToast('Código de 8 dígitos gerado! Digite no seu WhatsApp.');
        } else {
            showToast(data.error || 'Erro ao gerar código.');
        }
    } catch (e) {
        showToast('Erro de conexão ao solicitar código.');
    } finally {
        btn.disabled = false;
        btn.innerText = '🔑 Gerar Código';
    }
}

async function refreshNewQR() {
    showToast('Gerando novo código QR limpo...');
    const resultBox = document.getElementById('pairCodeResultBox');
    if (resultBox) resultBox.style.display = 'none';
    const qrImg = document.getElementById('qrImg');
    const qrLoading = document.getElementById('qrLoading');
    if (qrImg) qrImg.style.display = 'none';
    if (qrLoading) {
        qrLoading.style.display = 'block';
        document.getElementById('qrLoadingText').innerText = 'Limpando sessão e solicitando novo QR Code...';
    }
    try {
        await fetch('/api/restart?clean=true', { method: 'POST' });
    } catch (e) {
        showToast('Erro ao gerar novo QR code.');
    }
}

function restartWhatsApp() {
    switchNav('connect');
    refreshNewQR();
}

async function disconnectWhatsApp() {
    if (!confirm('Deseja realmente desconectar o WhatsApp?')) return;
    showToast('Desconectando...');
    try {
        await fetch('/api/disconnect', { method: 'POST' });
    } catch (e) {
        showToast('Erro ao desconectar.');
    }
}

// ==================== FLOW BUILDER ====================
async function loadFlow() {
    try {
        const res = await fetch('/api/data');
        const data = await res.json();
        steps = data.steps || [];
        renderFlow();
    } catch (e) {
        showToast('Erro ao carregar o fluxo.');
    }
}

function renderMediaPreview(mediaPath) {
    if (!mediaPath) return '<span style="color: var(--text-muted);">Nenhuma mídia anexada</span>';
    const ext = mediaPath.split('.').pop().toLowerCase();
    const fileName = mediaPath.split('/').pop();
    if (['mp3', 'ogg', 'm4a', 'wav'].includes(ext)) {
        return `<audio controls src="/${mediaPath}"></audio>`;
    } else if (['jpg', 'jpeg', 'png', 'gif', 'webp'].includes(ext)) {
        return `<img src="/${mediaPath}" alt="Mídia"> <span style="font-size: 12px; color: var(--text-muted);">${escapeHtml(fileName)}</span>`;
    } else if (['mp4', 'mov', 'avi'].includes(ext)) {
        return `<video src="/${mediaPath}" style="width: 56px; height: 42px; border-radius: 6px; object-fit: cover;" muted></video> <span style="font-size: 12px; color: var(--text-muted);">${escapeHtml(fileName)}</span>`;
    }
    return `📄 <span style="font-size: 12px; color: var(--text-muted);">${escapeHtml(fileName)}</span>`;
}

function renderFlow() {
    const container = document.getElementById('stepsTimeline');
    container.innerHTML = '';

    if (steps.length === 0) {
        container.innerHTML = '<div class="flow-step-card" style="padding: 36px; text-align: center; color: var(--text-muted);">Nenhum bloco criado ainda. Clique nos botões abaixo para montar o fluxo!</div>';
        return;
    }

    steps.forEach((step, idx) => {
        if (idx > 0) {
            const conn = document.createElement('div');
            conn.className = 'flow-connector';
            container.appendChild(conn);
        }

        const card = document.createElement('div');
        card.className = 'flow-step-card';

        let bodyHtml = '';
        if (step.type === 'wait') {
            bodyHtml = `
                <div style="display: flex; align-items: center; gap: 12px; flex-wrap: wrap;">
                    <label style="font-size: 13px; font-weight: 600;">Tempo de espera base (segundos):</label>
                    <input type="number" min="1" class="form-input" style="width: 100px;" value="${step.duration || 5}" onchange="steps[${idx}].duration = this.value">
                    <span style="font-size: 11.5px; color: var(--text-muted);">🛡️ Anti-Ban adiciona variação humana Gaussiana automática</span>
                </div>
            `;
        } else {
            const notice = step.type === 'question'
                ? `<div class="question-notice">🛑 <strong>Pergunta com Pausa:</strong> O bot envia esta mensagem e <u>aguarda a resposta do cliente</u> no WhatsApp antes de avançar para o próximo bloco.</div>`
                : step.type === 'handoff'
                ? `<div class="question-notice" style="background:#FDF2F8; border-color:#FBCFE8; color:#9D174D;">👤 <strong>Transbordo Humano:</strong> Envia a mensagem opcional abaixo e pausa o bot para um atendente assumir no Chat ao Vivo.</div>`
                : '';

            bodyHtml = `
                ${notice}
                <div class="var-pills">
                    <span>Variáveis & Anti-Ban:</span>
                    <button type="button" class="var-pill" onclick="insertStepVar(${idx}, '{nome}')">+ {nome}</button>
                    <button type="button" class="var-pill" onclick="insertStepVar(${idx}, '{telefone}')">+ {telefone}</button>
                    <button type="button" class="var-pill" onclick="insertStepVar(${idx}, '{Olá|Oi|Tudo bem}')" title="Spintax varia o texto automaticamente para cada cliente">+ 🔀 Spintax {Olá|Oi}</button>
                </div>
                <textarea id="stepText-${idx}" class="step-textarea" placeholder="${step.type === 'question' ? 'Digite a pergunta que o bot fará...' : 'Digite o texto da mensagem...'}" oninput="steps[${idx}].text = this.value">${escapeHtml(step.text || '')}</textarea>
                <div class="media-dropzone">
                    <div class="media-preview-box">${renderMediaPreview(step.media)}</div>
                    <div style="display: flex; gap: 6px;">
                        <input type="file" id="file-${idx}" style="display: none;" onchange="uploadStepMedia(${idx}, this.files[0])">
                        <button class="btn btn-outline btn-sm" onclick="document.getElementById('file-${idx}').click()">📎 ${step.media ? 'Alterar Mídia' : 'Anexar Áudio/Foto/Vídeo'}</button>
                        ${step.media ? `<button class="btn btn-danger btn-sm" onclick="removeStepMedia(${idx})">✕</button>` : ''}
                    </div>
                </div>
            `;
        }

        card.innerHTML = `
            <div class="step-header">
                <div class="step-header-left">
                    <span class="step-number-tag">#${idx + 1}</span>
                    <select class="step-type-select ${step.type}" onchange="changeStepType(${idx}, this.value)">
                        <option value="message" ${step.type === 'message' ? 'selected' : ''}>💬 Mensagem</option>
                        <option value="question" ${step.type === 'question' ? 'selected' : ''}>❓ Pergunta (Aguardar Resposta)</option>
                        <option value="wait" ${step.type === 'wait' ? 'selected' : ''}>⏱️ Espera / Delay</option>
                        <option value="handoff" ${step.type === 'handoff' ? 'selected' : ''}>👤 Transbordo Humano</option>
                    </select>
                </div>
                <div class="step-tools">
                    ${idx > 0 ? `<button class="icon-btn" title="Mover para cima" onclick="moveStep(${idx}, -1)">↑</button>` : ''}
                    ${idx < steps.length - 1 ? `<button class="icon-btn" title="Mover para baixo" onclick="moveStep(${idx}, 1)">↓</button>` : ''}
                    <button class="icon-btn" title="Duplicar bloco" onclick="duplicateStep(${idx})">⧉</button>
                    <button class="icon-btn delete" title="Apagar bloco" onclick="deleteStep(${idx})">🗑️</button>
                </div>
            </div>
            <div class="step-body">${bodyHtml}</div>
        `;
        container.appendChild(card);
    });
}

function insertStepVar(idx, variable) {
    const ta = document.getElementById('stepText-' + idx);
    if (!ta) return;
    const start = ta.selectionStart ?? ta.value.length;
    const end = ta.selectionEnd ?? ta.value.length;
    ta.value = ta.value.slice(0, start) + variable + ta.value.slice(end);
    steps[idx].text = ta.value;
    ta.focus();
}

function changeStepType(idx, newType) {
    steps[idx].type = newType;
    if (newType === 'wait' && !steps[idx].duration) steps[idx].duration = '5';
    renderFlow();
}

function addStep(type) {
    steps.push({
        id: String(Date.now()),
        type,
        text: type === 'handoff' ? 'Estou transferindo o seu atendimento para um de nossos especialistas. Aguarde um instante!' : '',
        media: null,
        duration: type === 'wait' ? '5' : undefined
    });
    renderFlow();
    const container = document.querySelector('.flow-container');
    if (container) container.scrollTop = container.scrollHeight;
}

function duplicateStep(idx) {
    const clone = JSON.parse(JSON.stringify(steps[idx]));
    clone.id = String(Date.now());
    steps.splice(idx + 1, 0, clone);
    renderFlow();
}

function moveStep(idx, dir) {
    const target = idx + dir;
    if (target < 0 || target >= steps.length) return;
    [steps[idx], steps[target]] = [steps[target], steps[idx]];
    renderFlow();
}

function deleteStep(idx) {
    if (confirm('Deseja apagar este bloco do fluxo?')) {
        steps.splice(idx, 1);
        renderFlow();
    }
}

async function uploadStepMedia(idx, file) {
    if (!file) return;
    showToast('Enviando e convertendo mídia...');
    const formData = new FormData();
    formData.append('file', file);
    try {
        const res = await fetch('/api/upload', { method: 'POST', body: formData });
        const data = await res.json();
        if (data.success) {
            steps[idx].media = data.path;
            renderFlow();
            showToast('Mídia anexada com sucesso!');
        }
    } catch (e) {
        showToast('Erro ao enviar mídia.');
    }
}

function removeStepMedia(idx) {
    steps[idx].media = null;
    renderFlow();
}

async function saveFlow() {
    const btn = document.getElementById('saveFlowBtn');
    btn.innerText = 'Salvando...';
    btn.disabled = true;
    try {
        const res = await fetch('/api/save-steps', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ steps })
        });
        const data = await res.json();
        if (data.success) showToast('Fluxo salvo e ativado com sucesso!');
        else showToast('Erro ao salvar fluxo.');
    } catch (e) {
        showToast('Erro de conexão ao salvar.');
    } finally {
        btn.innerText = '💾 Salvar Fluxo';
        btn.disabled = false;
    }
}

// ==================== LIVE FLOW SIMULATOR ====================
function toggleSimulator() {
    const drawer = document.getElementById('simulatorDrawer');
    drawer.classList.toggle('open');
    if (drawer.classList.contains('open') && document.getElementById('simMessages').children.length === 0) {
        resetSimulator();
    }
}

function resetSimulator() {
    clearTimeout(simTimer);
    simStepIdx = 0;
    simStatus = 'idle';
    const box = document.getElementById('simMessages');
    box.innerHTML = '';
    appendSimMsg('sys', 'Simulador pronto. Envie qualquer mensagem abaixo (ex: "Olá") para iniciar o fluxo!');
    document.getElementById('simTypingStatus').innerText = 'online • pronto para testar';
}

function appendSimMsg(kind, text, media) {
    const box = document.getElementById('simMessages');
    const div = document.createElement('div');
    div.className = 'sim-msg ' + kind;
    let html = '';
    if (media) html += `<div style="margin-bottom:6px;">${renderMediaPreview(media)}</div>`;
    if (text) html += `<div>${escapeHtml(text)}</div>`;
    div.innerHTML = html;
    box.appendChild(div);
    box.scrollTop = box.scrollHeight;
}

function sendSimulatorMessage() {
    const input = document.getElementById('simInput');
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    appendSimMsg('user', text);

    if (text.toLowerCase() === '#reset' || text.toLowerCase() === '#reiniciar') {
        clearTimeout(simTimer);
        simStepIdx = 0;
        simStatus = 'idle';
        appendSimMsg('bot', '🔄 O seu fluxo foi reiniciado com sucesso!\nEnvie qualquer mensagem para começar novamente.');
        return;
    }

    if (simStatus === 'idle') {
        simStatus = 'running';
        runSimStep(0);
    } else if (simStatus === 'waiting_reply') {
        simStatus = 'running';
        runSimStep(simStepIdx + 1);
    } else if (simStatus === 'paused') {
        appendSimMsg('sys', 'Bot pausado (atendimento humano assumiu). Envie #reset para reiniciar o teste.');
    } else if (simStatus === 'completed') {
        appendSimMsg('sys', 'Fluxo já concluído. Envie #reset para testar novamente.');
    }
}

function runSimStep(idx) {
    const statusEl = document.getElementById('simTypingStatus');
    if (idx >= steps.length) {
        simStatus = 'completed';
        statusEl.innerText = 'online • fluxo concluído';
        appendSimMsg('sys', '✅ Fluxo concluído com sucesso!');
        return;
    }

    simStepIdx = idx;
    const step = steps[idx];
    let resolved = (step.text || '').replace(/\{nome\}/gi, 'Cliente Teste').replace(/\{telefone\}/gi, '+258840000000');
    resolved = resolved.replace(/\{([^{}]*\|[^{}]*)\}/g, (_, grp) => {
        const parts = grp.split('|');
        return parts[Math.floor(Math.random() * parts.length)];
    });

    if (step.type === 'wait') {
        const sec = Math.min(parseFloat(step.duration) || 2, 4);
        statusEl.innerText = `aguardando ${step.duration || 2}s (simulado em ${sec}s)...`;
        appendSimMsg('sys', `⏱️ Espera de ${step.duration || 2}s (+ jitter Anti-Ban)`);
        simTimer = setTimeout(() => runSimStep(idx + 1), sec * 1000);
    } else if (step.type === 'handoff') {
        statusEl.innerText = 'digitando...';
        simTimer = setTimeout(() => {
            if (resolved || step.media) appendSimMsg('bot', resolved, step.media);
            appendSimMsg('sys', '👤 Transferido para atendimento humano (bot pausado)');
            simStatus = 'paused';
            statusEl.innerText = 'atendimento humano';
        }, 900);
    } else if (step.type === 'question') {
        statusEl.innerText = 'digitando...';
        simTimer = setTimeout(() => {
            appendSimMsg('bot', resolved, step.media);
            simStatus = 'waiting_reply';
            statusEl.innerText = 'aguardando sua resposta...';
            appendSimMsg('sys', '🛑 Pergunta enviada — responda abaixo para continuar o fluxo');
        }, 900);
    } else {
        const isAudio = step.media && /\.(ogg|mp3|m4a|wav)$/i.test(step.media);
        statusEl.innerText = isAudio ? 'gravando áudio...' : 'digitando...';
        simTimer = setTimeout(() => {
            appendSimMsg('bot', resolved, step.media);
            statusEl.innerText = 'online';
            simTimer = setTimeout(() => runSimStep(idx + 1), 650);
        }, 900);
    }
}

// ==================== LIVE CHAT ====================
async function loadChats() {
    try {
        const res = await fetch('/api/chats');
        const data = await res.json();
        if (data.success) {
            allChats = data.chats || [];
            renderChatList();
            if (activeChatJid && currentTab === 'chat') {
                loadActiveMessages(activeChatJid, true);
            }
        }
    } catch (e) {}
}

function setChatFilter(filter, btnEl) {
    chatFilter = filter;
    document.querySelectorAll('.filter-tab').forEach(b => b.classList.remove('active'));
    if (btnEl) btnEl.classList.add('active');
    renderChatList();
}

function renderChatList() {
    const list = document.getElementById('chatList');
    if (!list) return;
    const search = (document.getElementById('searchChat')?.value || '').toLowerCase();
    list.innerHTML = '';

    const filtered = allChats.filter(c => {
        const matchesSearch =
            (c.name || '').toLowerCase().includes(search) ||
            (c.phone || '').toLowerCase().includes(search);
        if (!matchesSearch) return false;
        if (chatFilter === 'bot') return (c.botStatus || 'active') === 'active';
        if (chatFilter === 'human') return c.botStatus === 'paused';
        return true;
    });

    if (filtered.length === 0) {
        list.innerHTML = '<div style="padding: 28px 16px; text-align: center; color: var(--text-light); font-size: 13px;">Nenhuma conversa encontrada.</div>';
        return;
    }

    filtered.forEach(chat => {
        const item = document.createElement('div');
        item.className = 'chat-item' + (activeChatJid === chat.id ? ' active' : '');
        item.onclick = () => selectChat(chat.id);

        const initial = (chat.name || 'C').charAt(0).toUpperCase();
        const isBot = (chat.botStatus || 'active') === 'active';

        item.innerHTML = `
            <div class="chat-avatar">${escapeHtml(initial)}</div>
            <div class="chat-info">
                <div class="chat-header-line">
                    <div class="chat-name">${escapeHtml(chat.name || chat.phone)}</div>
                    <div class="chat-time">${new Date(chat.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</div>
                </div>
                <div class="chat-preview-line">
                    <div class="chat-preview">${escapeHtml(chat.lastMessage || '')}</div>
                    ${chat.unread > 0 ? `<span class="unread-pill">${chat.unread}</span>` : ''}
                </div>
                <div class="chat-tags">
                    <span class="chat-tag ${isBot ? 'tag-bot' : 'tag-human'}">${isBot ? '🤖 Bot Ativo' : '👤 Humano'}</span>
                </div>
            </div>
        `;
        list.appendChild(item);
    });
}

async function selectChat(jid) {
    activeChatJid = jid;
    renderChatList();
    document.getElementById('threadHeader').style.display = 'flex';
    document.getElementById('composerWrap').style.display = 'block';
    await loadActiveMessages(jid, false);
}

async function loadActiveMessages(jid, preserveScroll = false) {
    try {
        const res = await fetch(`/api/messages/${encodeURIComponent(jid)}`);
        const data = await res.json();
        if (!data.success || !data.chat) return;

        const chat = data.chat;
        const initial = (chat.name || 'C').charAt(0).toUpperCase();
        document.getElementById('activeName').innerText = chat.name || chat.phone;
        document.getElementById('activePhone').innerText = chat.phone;
        document.getElementById('activeAvatar').innerText = initial;

        const flowStatusEl = document.getElementById('activeFlowStatus');
        const fs = data.flowState;
        if (!fs) {
            flowStatusEl.innerText = 'Não iniciado';
            flowStatusEl.style.background = '#F1F5F9';
            flowStatusEl.style.color = '#475569';
        } else if (fs.status === 'completed') {
            flowStatusEl.innerText = 'Fluxo Concluído';
            flowStatusEl.style.background = '#D1FAE5';
            flowStatusEl.style.color = '#065F46';
        } else if (fs.status === 'waiting_reply') {
            flowStatusEl.innerText = `Passo ${fs.currentStepIndex + 1}: Aguardando Resposta`;
            flowStatusEl.style.background = '#FEF3C7';
            flowStatusEl.style.color = '#92400E';
        } else if (fs.status === 'paused') {
            flowStatusEl.innerText = 'Bot Pausado';
            flowStatusEl.style.background = '#FEE2E2';
            flowStatusEl.style.color = '#B91C1C';
        } else {
            flowStatusEl.innerText = `Passo ${fs.currentStepIndex + 1}: Em andamento`;
            flowStatusEl.style.background = '#EEF2FF';
            flowStatusEl.style.color = '#4338CA';
        }

        const isBot = (chat.botStatus || 'active') === 'active';
        const botBtn = document.getElementById('botToggleBtn');
        botBtn.innerText = isBot ? '🤖 Bot: Ativo' : '👤 Atendimento Humano';
        botBtn.className = isBot ? 'btn btn-outline btn-sm' : 'btn btn-primary btn-sm';

        const area = document.getElementById('messagesArea');
        const wasAtBottom = area.scrollHeight - area.scrollTop - area.clientHeight < 60;
        area.innerHTML = '';

        (chat.messages || []).forEach(item => {
            const bubble = document.createElement('div');
            bubble.className = 'msg-bubble ' + (item.fromMe ? 'outgoing' : 'incoming');
            const senderLabel = item.fromMe ? (item.sender === 'agent' ? '👤 Atendente' : '🤖 Bot') : '';
            const mediaHtml = item.media ? `<div style="margin-bottom:6px;">${renderMediaPreview(item.media)}</div>` : '';
            bubble.innerHTML = `
                ${senderLabel ? `<span class="msg-sender-tag">${senderLabel}</span>` : ''}
                ${mediaHtml}
                ${item.text ? `<div>${escapeHtml(item.text)}</div>` : ''}
                <div class="msg-time">${new Date(item.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</div>
            `;
            area.appendChild(bubble);
        });

        if (!preserveScroll || wasAtBottom) {
            area.scrollTop = area.scrollHeight;
        }
    } catch (e) {}
}

async function sendManualMessage() {
    const input = document.getElementById('messageInput');
    const text = input.value.trim();
    if (!text || !activeChatJid) return;

    input.value = '';
    try {
        const res = await fetch('/api/send', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jid: activeChatJid, message: text })
        });
        const data = await res.json();
        if (!res.ok) {
            showToast(data.error || 'Erro ao enviar mensagem.');
        } else {
            await loadActiveMessages(activeChatJid);
            loadChats();
        }
    } catch (e) {
        showToast('Erro ao enviar mensagem.');
    }
}

async function sendChatMedia(file) {
    if (!file || !activeChatJid) return;
    showToast('Enviando mídia para o cliente...');
    const formData = new FormData();
    formData.append('file', file);
    try {
        const upRes = await fetch('/api/upload', { method: 'POST', body: formData });
        const upData = await upRes.json();
        if (!upData.success) return showToast('Falha no upload.');

        const sendRes = await fetch('/api/send', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jid: activeChatJid, message: '', media: upData.path })
        });
        const sendData = await sendRes.json();
        if (sendRes.ok && sendData.success) {
            showToast('Mídia enviada no WhatsApp!');
            await loadActiveMessages(activeChatJid);
            loadChats();
        } else {
            showToast(sendData.error || 'Erro ao enviar mídia.');
        }
    } catch (e) {
        showToast('Erro ao enviar mídia.');
    }
}

async function toggleBotForCurrentChat() {
    if (!activeChatJid) return;
    try {
        const res = await fetch(`/api/bot-toggle/${encodeURIComponent(activeChatJid)}`, { method: 'POST' });
        const data = await res.json();
        if (data.success) {
            showToast(data.botStatus === 'active' ? 'Bot reativado nesta conversa.' : 'Bot pausado. Atendimento humano ativo.');
            await loadActiveMessages(activeChatJid);
            loadChats();
        }
    } catch (e) {}
}

async function resetFlowForCurrentChat() {
    if (!activeChatJid) return;
    if (!confirm('Deseja reiniciar o fluxo deste contato para o Passo 1?')) return;
    try {
        const res = await fetch(`/api/reset-user/${encodeURIComponent(activeChatJid)}`, { method: 'POST' });
        const data = await res.json();
        if (data.success) {
            showToast('Fluxo reiniciado para este contato!');
            await loadActiveMessages(activeChatJid);
            loadChats();
        }
    } catch (e) {
        showToast('Erro ao reiniciar fluxo.');
    }
}

// ==================== BOOTSTRAP ====================
async function bootstrapApp() {
    await loadFlow();
    checkStatus();
    if (currentTab === 'chat') loadChats();
}

window.addEventListener('DOMContentLoaded', () => {
    const token = localStorage.getItem('utalk_auth_token');
    if (!token) {
        showLockScreen();
    } else {
        bootstrapApp();
    }

    setInterval(() => {
        if (!localStorage.getItem('utalk_auth_token')) return;
        if (currentTab === 'chat') loadChats();
    }, 3000);
});
