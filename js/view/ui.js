// ============================================================================
// ui.js - MFD 儀表板與輸入控制 (5檔磁吸滑軌控制)
// ============================================================================

function uiCurrentTeamId() { return GameContext.getActiveTeamId(); }
function uiCurrentTeam() { return GameContext.getActiveTeam(); }
function uiRefreshPreview(team) { GameContext.callService('updateTacticalPreview', team); }
let uiAutoAIBattleTimer = null;
let uiAutoAIFirstDelayDone = false;

function uiClearAutoAIBattleTimer() {
    if (uiAutoAIBattleTimer) {
        clearTimeout(uiAutoAIBattleTimer);
        uiAutoAIBattleTimer = null;
    }
}
let uiPhaseBannerHideTimer = null;

function uiShowPhaseBanner(html, persist = false) {
    const phaseBanner = document.getElementById('phase-banner');
    if (!phaseBanner) return;
    if (uiPhaseBannerHideTimer) {
        clearTimeout(uiPhaseBannerHideTimer);
        uiPhaseBannerHideTimer = null;
    }
    phaseBanner.innerHTML = html;
    phaseBanner.style.display = 'block';
    phaseBanner.style.opacity = '1';
    phaseBanner.style.zIndex = '9500';
    if (!persist) {
        uiPhaseBannerHideTimer = setTimeout(() => {
            phaseBanner.style.opacity = '0';
            uiPhaseBannerHideTimer = null;
        }, 2200);
    }
}
window.uiShowPhaseBanner = uiShowPhaseBanner;
function uiAreBothTeamsAI() {
    return !!(teams.red && teams.blue && teams.red.aiEnabled && teams.blue.aiEnabled && !teams.red.isDestroyed && !teams.blue.isDestroyed);
}
function uiScheduleBothAITurn() {
    uiClearAutoAIBattleTimer();
    if (!uiAreBothTeamsAI() || GameContext.isAnimating() || GameContext.isReplayMode()) return;
    const turnNo = Number(GameContext.state.currentTurn || 1);
    if (turnNo <= 1 && Array.isArray(GameContext.state.battleLog) && GameContext.state.battleLog.length === 0) {
        uiAutoAIFirstDelayDone = false;
    }
    const delayMs = uiAutoAIFirstDelayDone ? 0 : 3000;
    const statusText = delayMs > 0 ? 'NPC: 3秒後自動提交' : 'NPC: 自動提交中';

    GameContext.stateMachine.setAIStatus('red', 'autoplan', statusText);
    GameContext.stateMachine.setAIStatus('blue', 'autoplan', statusText);
    updateDashboardUI(teams[uiCurrentTeamId()]);

    uiAutoAIBattleTimer = setTimeout(() => {
        uiAutoAIBattleTimer = null;
        if (!uiAutoAIFirstDelayDone) uiAutoAIFirstDelayDone = true;
        if (!uiAreBothTeamsAI() || GameContext.isAnimating() || GameContext.isReplayMode()) return;
        uiRunAI('red');
        uiRunAI('blue');
        if ((teams.red.ready || teams.red.isDestroyed) && (teams.blue.ready || teams.blue.isDestroyed)) {
            if (window.executeTurnSimultaneously) window.executeTurnSimultaneously();
        }
    }, delayMs);
}
function uiTeamLabel(teamId) {
    const t = teams[teamId];
    return `${teamId.toUpperCase()} TEAM [${t && t.aiEnabled ? 'AI' : 'PLAYER'}]`;
}
function uiRefreshTeamModeButtons() {
    const btnRed = document.getElementById('btn-sel-red');
    const btnBlue = document.getElementById('btn-sel-blue');
    if (btnRed) {
        btnRed.innerText = uiTeamLabel('red');
        btnRed.title = '左鍵選擇 RED；右鍵或雙擊切換 PLAYER/AI';
    }
    if (btnBlue) {
        btnBlue.innerText = uiTeamLabel('blue');
        btnBlue.title = '左鍵選擇 BLUE；右鍵或雙擊切換 PLAYER/AI';
    }
}
function uiToggleAI(teamId) {
    const t = teams[teamId];
    if (!t || t.ready || GameContext.isAnimating() || GameContext.isReplayMode()) return;
    GameContext.stateMachine.toggleAI(teamId);
    if (!t.aiEnabled && uiAIDebugExpandedTeam === teamId) uiAIDebugExpandedTeam = null;
    uiClearAutoAIBattleTimer();
    uiRefreshTeamModeButtons();
    updateDashboardUI(t);
    uiRefreshPreview(t);
    uiRefreshAIDebugPanel();
    uiRenderTempScorePanel();
    showSMSAlert(`${teamId.toUpperCase()} ${t.aiEnabled ? '切換為 NPC AI' : '切換為玩家控制'}`, t.aiEnabled ? '#ffbb00' : '#00ff88');
    if (uiAreBothTeamsAI()) uiScheduleBothAITurn();
}
function uiRunAI(teamId) {
    const t = teams[teamId];
    if (!t || !t.aiEnabled || t.ready || t.isDestroyed || GameContext.isAnimating() || GameContext.isReplayMode()) return false;
    if (!window.AirArenaAI) return false;
    const action = window.AirArenaAI.run(teamId);
    updateDashboardUI(t);
    if (!t.ready) uiRefreshPreview(t);
    uiRefreshAIDebugPanel();
    return !!action;
}
function uiMaybeRunAIAndResolve(teamId) {
    const t = teams[teamId];
    if (!t || !t.aiEnabled || t.ready || t.isDestroyed) return false;
    const didRun = uiRunAI(teamId);
    if (!didRun) return false;
    const oppId = teamId === 'red' ? 'blue' : 'red';
    if (teams[teamId].ready && (teams[oppId].ready || teams[oppId].isDestroyed)) {
        if (window.executeTurnSimultaneously) window.executeTurnSimultaneously();
    }
    return true;
}

let uiAIDebugVisible = true;
let uiAIDebugExpandedTeam = null;
const uiTempScoreStorageKey = 'airarena_temp_score_v1';
let uiTempScore = {
    heuristic: 0,
    hybrid: 0,
    logs: []
};

function uiLoadTempScore() {
    try {
        const raw = window.localStorage.getItem(uiTempScoreStorageKey);
        if (!raw) return;
        const parsed = JSON.parse(raw);
        uiTempScore.heuristic = Number(parsed.heuristic || 0);
        uiTempScore.hybrid = Number(parsed.hybrid || 0);
        uiTempScore.logs = Array.isArray(parsed.logs) ? parsed.logs.slice(0, 12) : [];
    } catch (err) {
        console.warn('[temp-score] load failed', err);
    }
}

function uiSaveTempScore() {
    try {
        window.localStorage.setItem(uiTempScoreStorageKey, JSON.stringify(uiTempScore));
    } catch (err) {
        console.warn('[temp-score] save failed', err);
    }
}

function uiActivePolicyMode() {
    const currentTeam = uiCurrentTeam();
    if (!currentTeam) return 'heuristic';
    return (currentTeam.aiPolicyMode === 'hybrid') ? 'hybrid' : 'heuristic';
}

function uiRenderTempScorePanel() {
    const heuristicEl = document.getElementById('temp-score-heuristic');
    const hybridEl = document.getElementById('temp-score-hybrid');
    const activeModeEl = document.getElementById('temp-score-active-mode');
    const logEl = document.getElementById('temp-score-log');
    if (!heuristicEl || !hybridEl || !activeModeEl || !logEl) return;

    heuristicEl.innerText = String(uiTempScore.heuristic || 0);
    hybridEl.innerText = String(uiTempScore.hybrid || 0);
    const activeMode = uiActivePolicyMode();
    activeModeEl.innerText = `目前模式: ${activeMode.toUpperCase()}`;

    if (!uiTempScore.logs.length) {
        logEl.innerHTML = '<div class="temp-score-log-entry">(尚無記錄)</div>';
        return;
    }
    logEl.innerHTML = uiTempScore.logs.map((entry) => {
        const delta = entry.delta > 0 ? `+${entry.delta}` : `${entry.delta}`;
        return `<div class="temp-score-log-entry">T${entry.turn} ${entry.mode.toUpperCase()} ${delta} ${entry.note ? `| ${entry.note}` : ''}</div>`;
    }).join('');
}

function uiPushTempScoreLog(mode, delta, note = '') {
    uiTempScore.logs.unshift({
        turn: Number(GameContext.state.currentTurn || 1),
        mode,
        delta,
        note: String(note || '').trim().slice(0, 80)
    });
    uiTempScore.logs = uiTempScore.logs.slice(0, 12);
}

function uiAdjustTempScore(mode, delta, note = '') {
    const normalizedMode = mode === 'hybrid' ? 'hybrid' : 'heuristic';
    const step = Number(delta || 0);
    if (!step) return;
    uiTempScore[normalizedMode] = Number(uiTempScore[normalizedMode] || 0) + step;
    uiPushTempScoreLog(normalizedMode, step, note);
    uiSaveTempScore();
    uiRenderTempScorePanel();
}

function uiResetTempScore() {
    uiTempScore = { heuristic: 0, hybrid: 0, logs: [] };
    uiSaveTempScore();
    uiRenderTempScorePanel();
}

function uiFormatTuningMetaLine() {
    const meta = (typeof window !== 'undefined' && window.AIR_ARENA_AI_TUNING_META) ? window.AIR_ARENA_AI_TUNING_META : null;
    if (!meta) return 'TUNING default';
    const sourceRaw = String(meta.source || 'unknown');
    const sourceName = sourceRaw.split(/[\\/]/).pop();
    const generated = meta.generatedAt ? String(meta.generatedAt).replace('T', ' ').replace('Z', ' UTC') : '-';
    return `TUNING ${sourceName} @ ${generated}`;
}

function uiThreatLevelClass(level) {
    if (level === 'high') return 'ai-threat-high';
    if (level === 'medium') return 'ai-threat-medium';
    return 'ai-threat-low';
}

function uiThreatLogHtml(team) {
    const logs = Array.isArray(team.aiThreatLog) ? team.aiThreatLog.slice(0, 6) : [];
    if (!logs.length) return '<div class="ai-threat-log"><div class="ai-threat-title">THREAT LOG</div><div class="ai-threat-empty">(none)</div></div>';
    const rows = logs.map((item) => {
        const level = item.threatLevel || 'low';
        const sev = (typeof item.threatScore === 'number') ? item.threatScore.toFixed(2) : '-';
        const los = item.losBlocked ? 'MASKED' : 'OPEN';
        const dist = (item.distance !== undefined && item.distance !== null) ? item.distance : '-';
        const ang = (item.angleDeg !== undefined && item.angleDeg !== null) ? item.angleDeg : '-';
        const asp = (item.enemyAspectDeg !== undefined && item.enemyAspectDeg !== null) ? item.enemyAspectDeg : '-';
        const cover = (item.coverDistance !== undefined && item.coverDistance !== null) ? item.coverDistance : '-';
        const mask = (item.maskScore !== undefined && item.maskScore !== null) ? item.maskScore : '-';
        return `<div class="ai-threat-entry ${uiThreatLevelClass(level)}">` +
            `<span class="ai-threat-badge">${level.toUpperCase()}</span>` +
            `T${item.turn} ${item.flare ? 'FLARE' : 'EVADE'} D${dist} A${ang} ASP${asp} LOS:${los} CVR:${cover} MASK:${mask} ${item.maskState || 'none'} R:${item.collisionRisk || 'low'} S:${sev}` +
            `</div>`;
    }).join('');
    return `<div class="ai-threat-log"><div class="ai-threat-title">THREAT LOG</div>${rows}</div>`;
}

function uiFormatAIDebug(teamId) {
    const t = teams[teamId];
    if (!t) return `${teamId.toUpperCase()}: N/A`;
    if (!t.aiEnabled) return `<div>${teamId.toUpperCase()}: PLAYER</div>`;

    const action = t.aiLastAction;
    const dbg = action && action.debug ? action.debug : null;
    if (!dbg) return `<div>${teamId.toUpperCase()}: ${t.aiStatusText || 'NPC: 待機中'}</div>${uiThreatLogHtml(t)}`;

    const treeText = Array.isArray(dbg.tree) ? `- ${dbg.tree.join('\n- ')}` : '(none)';
    const threatLevelClass = uiThreatLevelClass(dbg.threatLevel || (dbg.missileThreat ? 'medium' : 'low'));
    const safety = dbg.safety || {};
    const policy = dbg.policy || {};
    return `<div>${teamId.toUpperCase()} | ${t.aiStatusText || dbg.mode || 'NPC'}</div>` +
        `<div>DST ${dbg.distance}m  ANG ${dbg.angleDeg}°</div>` +
        `<div>CLS ${dbg.closure}  SEP ${dbg.predictedSeparation}m</div>` +
        `<div>HEAD ${dbg.headOn}  THR ${action.throttle || '-'}  ${(action.weapon || 'gun').toUpperCase()}</div>` +
        `<div>SENSOR CONTACT ${dbg.contact ? 'YES' : 'NO'}  LIVE ${dbg.seenNow ? 'YES' : 'NO'}  MEM ${dbg.memoryTurnsLeft ?? 0}T  RADAR ${dbg.sensorRadar ? 'YES' : 'NO'}  VIS ${dbg.sensorVisual ? 'YES' : 'NO'}  LOS ${dbg.sensorLOS ? 'MASKED' : 'OPEN'}</div>` +
        `<div>LOCAL TARGET X ${dbg.targetLocalX ?? '-'}  Y ${dbg.targetLocalY ?? '-'}  Z ${dbg.targetLocalZ ?? '-'}</div>` +
        `<div>MSL-LOCK ${dbg.missileLock ? 'YES' : 'NO'}  RNG ${dbg.missileLockRange ?? '-'}m  ANG ${dbg.missileLockAngleDeg ?? '-'}°</div>` +
        `<div class="ai-threat-inline ${threatLevelClass}">MSL-THREAT ${(dbg.threatLevel || (dbg.missileThreat ? 'medium' : 'low')).toUpperCase()}  SCORE ${typeof dbg.threatScore === 'number' ? dbg.threatScore.toFixed(2) : '-'}  LOS ${dbg.losBlocked ? 'MASKED' : 'OPEN'}  EN-ASP ${dbg.enemyAspectDeg ?? '-'}°</div>` +
        `<div>COVER-DIST ${dbg.coverDistance ?? '-'}m  FWD ${dbg.coverForwardDistance ?? '-'}m  COLLISION-RISK ${(dbg.collisionRisk || 'low').toUpperCase()}  COVER-MODE ${(dbg.coverMode || 'clear').toUpperCase()}</div>` +
        `<div>MASK-SCORE ${dbg.maskScore ?? '-'}  MASK-DIST ${dbg.maskDistance ?? '-'}m  MASK-STATE ${(dbg.maskState || 'none').toUpperCase()}  PATH ${dbg.maskPathBlocked ? 'BLOCKED' : 'CLEAR'}  SAFE ${dbg.terrainSafeForMask ? 'YES' : 'NO'}</div>` +
        `<div>MASK-POINT ${dbg.maskPoint ? `(${dbg.maskPoint.x}, ${dbg.maskPoint.y}, ${dbg.maskPoint.z})` : '-'}</div>` +
        `<div>${uiFormatTuningMetaLine()}</div>` +
        `<div>POLICY ${(t.aiPolicyMode || 'heuristic').toUpperCase()}  PICK ${(policy.selectedState || dbg.mode || '-').toUpperCase()}  BASE ${(policy.baseState || '-').toUpperCase()}  SCORE ${policy.selectedScore ?? '-'}  OVERRIDE ${policy.overridden ? 'YES' : 'NO'}</div>` +
        `<div>SAFETY ${safety.overridden ? 'OVERRIDE' : 'OK'}  SEL ${(safety.selected || '-').toUpperCase()}  MINALT ${safety.minAlt ?? '-'}  AP ${safety.finalAP ?? '-'}  BLDG ${safety.buildingHit ? 'HIT' : 'CLEAR'}  FWDY ${safety.finalForwardY ?? '-'}  LOOP ${safety.climbLoopRisk ? 'YES' : 'NO'}</div>` +
        `<div>OVR ${(t.aiManualOverride || 'auto').toUpperCase()}  FLARE ${dbg.flareReserve ?? '-'}  CD ${dbg.flareCooldown ? 'WAIT' : 'READY'}  ACT-MSL ${dbg.actualMissileThreat ? 'YES' : 'NO'}</div>` +
        `<div>TREE:</div><div class="ai-tree">` + treeText + `</div>` +
        uiThreatLogHtml(t);
}
function uiPositionAIDebugPanel(teamId) {
    const panel = document.getElementById('ai-debug-panel');
    const anchor = document.getElementById(`btn-engage-${teamId}`);
    if (!panel || !anchor) return;
    const rect = anchor.getBoundingClientRect();
    const panelWidth = panel.offsetWidth || 420;
    const viewportWidth = window.innerWidth;
    let left = rect.left + (rect.width / 2) - (panelWidth / 2);
    left = Math.max(8, Math.min(viewportWidth - panelWidth - 8, left));
    panel.style.left = `${left}px`;
    panel.style.top = `${rect.bottom + 8}px`;
}
function uiRefreshAIDebugPanel() {
    const panel = document.getElementById('ai-debug-panel');
    const body = document.getElementById('ai-debug-body');
    const btnToggle = document.getElementById('btn-toggle-ai-debug');
    const title = document.getElementById('ai-debug-title');
    const content = document.getElementById('ai-debug-content');
    const overrideSelect = document.getElementById('ai-override-active');
    const policyModeSelect = document.getElementById('ai-policy-mode');
    if (!panel || !body || !btnToggle || !title || !content || !overrideSelect || !policyModeSelect) return;
    if (!CONFIG.debug) {
        panel.style.display = 'none';
        return;
    }

    const teamId = uiAIDebugExpandedTeam;
    const team = teamId ? teams[teamId] : null;
    const isOpen = !!(teamId && team && team.aiEnabled);

    panel.style.display = isOpen ? 'block' : 'none';
    if (!isOpen) return;

    body.style.display = uiAIDebugVisible ? 'grid' : 'none';
    btnToggle.innerText = uiAIDebugVisible ? '隱藏' : '顯示';
    title.innerText = `${teamId.toUpperCase()} NPC 決策樹`;
    content.innerHTML = uiFormatAIDebug(teamId);
    overrideSelect.value = team.aiManualOverride || 'auto';
    policyModeSelect.value = team.aiPolicyMode || 'heuristic';
    uiPositionAIDebugPanel(teamId);
}
function uiToggleAIDebugPanel() {
    uiAIDebugVisible = !uiAIDebugVisible;
    uiRefreshAIDebugPanel();
}
function uiApplyAIOverride(mode) {
    if (!uiAIDebugExpandedTeam) return;
    const teamId = uiAIDebugExpandedTeam;
    GameContext.stateMachine.setAIManualOverride(teamId, mode);
    uiRefreshAIDebugPanel();
    const t = teams[teamId];
    if (t && t.aiEnabled && !t.ready) {
        uiRunAI(teamId);
    }
}
function uiApplyAIPolicyMode(mode) {
    if (!uiAIDebugExpandedTeam) return;
    const teamId = uiAIDebugExpandedTeam;
    GameContext.stateMachine.setAIPolicyMode(teamId, mode);
    uiRefreshAIDebugPanel();
    const t = teams[teamId];
    if (t && t.aiEnabled && !t.ready) {
        uiRunAI(teamId);
    }
    uiRenderTempScorePanel();
}
function uiToggleAIDebugForTeam(teamId) {
    const t = teams[teamId];
    if (!t || !t.aiEnabled) return;
    if (uiAIDebugExpandedTeam === teamId) {
        uiAIDebugExpandedTeam = null;
    } else {
        uiAIDebugExpandedTeam = teamId;
        uiAIDebugVisible = true;
    }
    uiRefreshAIDebugPanel();
}

function uiArenaModeStatus(mode) {
    const arenaMode = GameContext && GameContext.sanitizeArenaMode ? GameContext.sanitizeArenaMode(mode) : 'buildings';
    if (arenaMode === 'blank') return '建築物: OFF / 碰撞: OFF / AI障礙: OFF';
    if (arenaMode === 'visual-only') return '建築物: ON / 碰撞: OFF / AI障礙: OFF';
    if (arenaMode === 'sparse-urban') return '建築物: 稀疏 / 碰撞: ON / AI障礙: ON';
    if (arenaMode === 'medium-urban') return '建築物: 中等 / 碰撞: ON / AI障礙: ON';
    if (arenaMode === 'dense-urban' || arenaMode === 'buildings') return '建築物: 密集 / 碰撞: ON / AI障礙: ON';
    if (arenaMode === 'obstacle-stress') return '建築物: ON / 碰撞: ON / AI障礙: ON / 壓力測試';
    return '建築物: ON / 碰撞: ON / AI障礙: ON';
}

function uiApplyDevPanelVisibility() {
    const dev = !!(CONFIG && CONFIG.debug);
    ['arena-mode-panel', 'temp-score-panel', 'ai-debug-panel'].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.style.display = dev ? '' : 'none';
    });
}

function uiRefreshArenaModePanel() {
    const select = document.getElementById('arena-mode-select');
    const status = document.getElementById('arena-mode-status');
    if (!select || !status || !GameContext) return;
    const mode = GameContext.getArenaMode ? GameContext.getArenaMode() : (GameContext.state && GameContext.state.arenaMode) || 'buildings';
    select.value = mode;
    status.textContent = uiArenaModeStatus(mode);
}

function uiApplyArenaMode(mode) {
    if (!GameContext || !GameContext.setArenaMode) return;
    const applied = GameContext.setArenaMode(mode);
    uiRefreshArenaModePanel();
    if (CONFIG.debug) console.log(`[UI] 場地模式切換: ${applied}`);
}

let isDraggingJoystick = false;
let isDraggingRollRing = false;
let initialMouseAngle = 0; 
let initialRingRoll = 0;   
window.lastRenderedTeamId = null;

document.addEventListener("DOMContentLoaded", () => {
    uiApplyDevPanelVisibility();
    if (CONFIG.debug) console.log("✈️ UI Manager initialized.");

    let btnRed = document.getElementById('btn-sel-red');
    let btnBlue = document.getElementById('btn-sel-blue');
    
    if(btnRed && btnBlue) {
        btnRed.addEventListener('click', () => {
            if(typeof selectTeam === 'function') selectTeam('red');
            btnRed.style.border = '2px solid #fff'; btnRed.style.color = '#fff'; btnRed.style.background = '#ff0055'; btnRed.style.boxShadow = '0 0 10px rgba(255,0,85,0.5)';
            btnBlue.style.border = '2px solid #444'; btnBlue.style.color = '#00bcd4'; btnBlue.style.background = '#111'; btnBlue.style.boxShadow = 'none';
            uiRefreshTeamModeButtons();
            uiRenderTempScorePanel();
        });
        btnBlue.addEventListener('click', () => {
            if(typeof selectTeam === 'function') selectTeam('blue');
            btnBlue.style.border = '2px solid #fff'; btnBlue.style.color = '#fff'; btnBlue.style.background = '#00bcd4'; btnBlue.style.boxShadow = '0 0 10px rgba(0,188,212,0.5)';
            btnRed.style.border = '2px solid #444'; btnRed.style.color = '#ff0055'; btnRed.style.background = '#111'; btnRed.style.boxShadow = 'none';
            uiRefreshTeamModeButtons();
            uiRenderTempScorePanel();
        });
        btnRed.addEventListener('contextmenu', (e) => { e.preventDefault(); uiToggleAI('red'); });
        btnBlue.addEventListener('contextmenu', (e) => { e.preventDefault(); uiToggleAI('blue'); });
        btnRed.addEventListener('dblclick', (e) => { e.preventDefault(); uiToggleAI('red'); });
        btnBlue.addEventListener('dblclick', (e) => { e.preventDefault(); uiToggleAI('blue'); });
        uiRefreshTeamModeButtons();
    }

    const btnToggleAIDebug = document.getElementById('btn-toggle-ai-debug');
    if (btnToggleAIDebug) btnToggleAIDebug.addEventListener('click', uiToggleAIDebugPanel);
    const overrideActive = document.getElementById('ai-override-active');
    if (overrideActive) overrideActive.addEventListener('change', (e) => uiApplyAIOverride(e.target.value));
    const policyModeActive = document.getElementById('ai-policy-mode');
    if (policyModeActive) policyModeActive.addEventListener('change', (e) => uiApplyAIPolicyMode(e.target.value));
    const arenaModeSelect = document.getElementById('arena-mode-select');
    if (arenaModeSelect) arenaModeSelect.addEventListener('change', (e) => uiApplyArenaMode(e.target.value));
    uiRefreshArenaModePanel();
    uiLoadTempScore();
    document.querySelectorAll('.temp-score-btn[data-score-mode]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const mode = btn.getAttribute('data-score-mode') || 'heuristic';
            const delta = Number(btn.getAttribute('data-score-delta') || 0);
            uiAdjustTempScore(mode, delta, 'manual');
        });
    });
    const btnScoreActivePlus = document.getElementById('btn-temp-score-active-plus');
    if (btnScoreActivePlus) btnScoreActivePlus.addEventListener('click', () => uiAdjustTempScore(uiActivePolicyMode(), 1, 'active-mode'));
    const btnScoreActiveMinus = document.getElementById('btn-temp-score-active-minus');
    if (btnScoreActiveMinus) btnScoreActiveMinus.addEventListener('click', () => uiAdjustTempScore(uiActivePolicyMode(), -1, 'active-mode'));
    const btnScoreReset = document.getElementById('btn-temp-score-reset');
    if (btnScoreReset) btnScoreReset.addEventListener('click', () => uiResetTempScore());
    const btnScoreNote = document.getElementById('btn-temp-score-note');
    const scoreNoteInput = document.getElementById('temp-score-note');
    if (btnScoreNote && scoreNoteInput) {
        btnScoreNote.addEventListener('click', () => {
            const note = String(scoreNoteInput.value || '').trim();
            if (!note) return;
            uiPushTempScoreLog(uiActivePolicyMode(), 0, note);
            uiSaveTempScore();
            uiRenderTempScorePanel();
            scoreNoteInput.value = '';
        });
    }
    uiRenderTempScorePanel();
    window.addEventListener('resize', () => uiRefreshAIDebugPanel());
    uiRefreshAIDebugPanel();

    // 🚀 全新節流閥：5 檔磁吸滑軌控制
    const thrTrack = document.getElementById('throttle-track');
    const thrHandle = document.getElementById('throttle-handle');
    let isDraggingThrottle = false;

    if (thrTrack && thrHandle) {
        const updateThrottleLogic = (clientY) => {
            let currentTeam = uiCurrentTeamId();
            let t = teams[currentTeam]; 
            if (!t || t.aiEnabled || t.isDestroyed || GameContext.isAnimating() || t.ready) return;
            
            const rect = thrTrack.getBoundingClientRect();
            let percent = 1.0 - ((clientY - rect.top) / rect.height);
            percent = Math.max(0, Math.min(1, percent));

            // 🟢 5 檔磁吸邊界計算
            let newLevel = 4; // 預設 MIL (4檔)
            if (percent > 0.9) newLevel = 5;      // AB
            else if (percent > 0.7) newLevel = 4; // MIL
            else if (percent > 0.45) newLevel = 3; // ECO
            else if (percent > 0.2) newLevel = 2; // IDL
            else newLevel = 1;                    // BRK (空氣減速板)

            // 後燃器過熱保險鎖定
            if (newLevel === 5 && t.heat > 40) {
                newLevel = 4; 
                showSMSAlert("🛑 溫度過高：必須低於 40°C 才能點火後燃器！", "#ff0055");
            }

            if (t.throttle !== newLevel) {
                if (!GameContext.stateMachine.setThrottle(currentTeam, newLevel)) return;
                updateDashboardUI(t); // 自動吸附定位
                uiRefreshPreview(t);
            }
        };

        thrHandle.addEventListener('mousedown', (e) => { isDraggingThrottle = true; });
        window.addEventListener('mousemove', (e) => { if (isDraggingThrottle) updateThrottleLogic(e.clientY); });
        window.addEventListener('mouseup', () => { isDraggingThrottle = false; });

        thrHandle.addEventListener('touchstart', (e) => { if (e.cancelable) e.preventDefault(); isDraggingThrottle = true; }, { passive: false });
        window.addEventListener('touchmove', (e) => { 
            if (isDraggingThrottle) {
                if (e.cancelable) e.preventDefault();
                let touch = Array.from(e.touches).find(evt => evt.target.closest('#throttle-track') || evt.target === thrHandle);
                if (touch) updateThrottleLogic(touch.clientY);
            }
        }, { passive: false });
        window.addEventListener('touchend', () => { isDraggingThrottle = false; });
    }

    // 🌟 SMS 武器切換
    let smsContent = document.getElementById('sms-text-content');
    if(smsContent) smsContent.addEventListener('click', () => {
        let currentTeam = uiCurrentTeamId();
        let t = teams[currentTeam]; 
        if (!t || t.aiEnabled || GameContext.isAnimating() || GameContext.isReplayMode() || t.isDestroyed || t.ready) return;
        
        const nextWeapon = GameContext.stateMachine.toggleWeaponMode(currentTeam);
        if (nextWeapon === 'missile') {
            showSMSAlert("🚀 FOX-2 飛彈系統通電中... [請點擊掛架開機]", "#ffbb00");
        } else {
            showSMSAlert("⚠️ 主保險關閉：切換至機砲模式", "#ff0055");
        }
        updateDashboardUI(t); 
        uiRefreshPreview(t);
    });

    // 🌟 掛架控制
    document.querySelectorAll('.pylon-switch-wrapper').forEach(el => {
        el.addEventListener('click', (e) => {
            let currentTeam = uiCurrentTeamId();
            let t = teams[currentTeam]; 
            if (!t || t.aiEnabled || GameContext.isAnimating() || GameContext.isReplayMode() || t.isDestroyed || t.ready) return;
            
            if (t.weapon !== 'missile') { showSMSAlert("⚠️ 錯誤：請先將 SMS 切換至飛彈模式", "#ffcc00"); return; }
            if (!t.pylons) { showSMSAlert("🛑 掛架系統尚未初始化", "#ff0055"); return; }
            let pylonId = parseInt(e.currentTarget.getAttribute('data-pylon'));
            let p = t.pylons.find(item => item.id === pylonId);
            if (!p || p.state === 'empty') { showSMSAlert("🛑 警告：該掛架彈藥耗盡", "#ff0055"); return; }
            const nextState = GameContext.stateMachine.togglePylonPower(currentTeam, pylonId);
            if (nextState === 'powering') showSMSAlert(`⚡ PYLON ${pylonId} 開始開機通電`, "#ffbb00");
            else if (nextState === 'standby') showSMSAlert(`ℹ️ PYLON ${pylonId} 電源切斷`, "#aaa");
            updateDashboardUI(t); 
            uiRefreshPreview(t);
        });
    });

    // 🌟 武器確認發射
    let btnEnt = document.getElementById('sms-enter-btn');
    if(btnEnt) btnEnt.addEventListener('click', () => {
        let currentTeam = uiCurrentTeamId();
        let t = teams[currentTeam]; 
        if (!t || t.aiEnabled || GameContext.isAnimating() || GameContext.isReplayMode() || t.isDestroyed || t.ready) return;
        
        if (t.weapon === 'gun') {
            const wasQueued = t.wpnQueued && t.queuedAction === 'gun';
            GameContext.stateMachine.toggleGunQueue(currentTeam);
            showSMSAlert(wasQueued ? "⚠️ 機砲保險已關閉" : "⚡ 機砲射擊線已通電", wasQueued ? "#aaa" : "#00ff88");
        } else {
            let armedCount = t.pylons ? t.pylons.filter(item => item.state === 'armed').length : 0;
            let poweringCount = t.pylons ? t.pylons.filter(item => item.state === 'powering').length : 0;
            if (armedCount > 0) {
                const wasQueued = t.wpnQueued && t.queuedAction === 'missile';
                GameContext.stateMachine.toggleMissileQueue(currentTeam);
                showSMSAlert(wasQueued ? "⚠️ 飛彈發射排程已取消" : `⚡ 飛彈排程鎖定 (${armedCount} 枚)`, wasQueued ? "#aaa" : "#00ffff");
            } else if (poweringCount > 0) { showSMSAlert("🛑 尋標頭開機中！", "#ffbb00");
            } else { GameContext.stateMachine.clearQueuedAction(currentTeam); showSMSAlert("🛑 無掛架就緒", "#ff0055"); }
        }
        updateDashboardUI(t); 
        uiRefreshPreview(t);
    });

    // 🌟 頂部 Flare 釋放與武裝事件
    const btnFlare = document.getElementById('btn-flare');
    if (btnFlare) {
        btnFlare.addEventListener('click', () => {
            let currentTeam = uiCurrentTeamId();
            let t = teams[currentTeam]; 
            if (!t || t.aiEnabled || t.isDestroyed || GameContext.isAnimating() || t.ready) return;
            
            if (t.flareAmmo <= 0) { showSMSAlert("🛑 FLARE EMPTY", "#ff0055"); return; }
            const wasArmed = t.flaresArmed;
            GameContext.stateMachine.toggleFlares(currentTeam);
            showSMSAlert(wasArmed ? "⚠️ 熱焰彈解除" : "🔆 熱焰彈排程中", wasArmed ? "#aaa" : "#ff9800");
            updateDashboardUI(t); 
            uiRefreshPreview(t);
        });
    }

    // 🌟 獨立的待命切換邏輯 (Toggle Logic)
function toggleReadyState(teamId) {
    let t = teams[teamId]; 
    if (!t || GameContext.isAnimating() || GameContext.isReplayMode() || t.isDestroyed) return;
    if (t.aiEnabled) return;

    const nextReady = !t.ready;
    if (!GameContext.stateMachine.setReady(teamId, nextReady)) return;

    if (nextReady) {
        // 進入待命時，清空當前的未確認搖桿輸入
        if (uiCurrentTeamId() === teamId) resetJoystickUI();
    }

    updateDashboardUI(teams[uiCurrentTeamId()]); // 觸發儀表更新

    // 檢查另一隊的狀態
    let oppId = teamId === 'red' ? 'blue' : 'red';
    if (nextReady && teams[oppId] && teams[oppId].aiEnabled && !teams[oppId].ready && !teams[oppId].isDestroyed) {
        uiMaybeRunAIAndResolve(oppId);
        return;
    }

    if (nextReady && (teams[oppId].ready || teams[oppId].isDestroyed)) { 
        // 雙方都待命，開始結算回合
        if(window.executeTurnSimultaneously) window.executeTurnSimultaneously();
    } else if (nextReady && uiCurrentTeamId() === teamId) { 
        // 只有自己待命，自動切換畫面給對方操作
        if(window.selectTeam) window.selectTeam(oppId); 
    }
}

let btnEngageRed = document.getElementById('btn-engage-red');
if(btnEngageRed) btnEngageRed.addEventListener('click', () => {
    if (teams.red && teams.red.aiEnabled) uiToggleAIDebugForTeam('red');
    else toggleReadyState('red');
});

let btnEngageBlue = document.getElementById('btn-engage-blue');
if(btnEngageBlue) btnEngageBlue.addEventListener('click', () => {
    if (teams.blue && teams.blue.aiEnabled) uiToggleAIDebugForTeam('blue');
    else toggleReadyState('blue');
});

    // 🌟 搖桿觸控事件
    const joyZone = document.getElementById('joystick-zone');
    if (joyZone) {
        joyZone.addEventListener('mousedown', startJoystickDrag); window.addEventListener('mousemove', doJoystickDrag); window.addEventListener('mouseup', endJoystickDrag);
        joyZone.addEventListener('touchstart', (e) => { if (e.cancelable) e.preventDefault(); startJoystickDrag(e.touches[0]); }, { passive: false }); 
        window.addEventListener('touchmove', (e) => { if (isDraggingJoystick) { if (e.cancelable) e.preventDefault(); doJoystickDrag(e.touches[0]); } }, { passive: false }); 
        window.addEventListener('touchend', endJoystickDrag);
    }

    // 🌟 滾轉輪 (Roll Ring) 觸控與旋轉
    const rollRing = document.getElementById('roll-ring'); const staticCenter = document.getElementById('control-assembly-center'); 
    if (rollRing && staticCenter) {
        function startRoll(clientX, clientY, e) {
            let currentTeam = uiCurrentTeamId();
            let t = teams[currentTeam]; 
            if (!t || t.aiEnabled || t.isDestroyed || GameContext.isAnimating() || t.ready) return;
            
            isDraggingRollRing = true; if(e && e.stopPropagation) e.stopPropagation(); 
            const rect = staticCenter.getBoundingClientRect(); initialMouseAngle = Math.atan2(clientX - (rect.left + rect.width / 2), -(clientY - (rect.top + rect.height / 2)));
            initialRingRoll = t.pendingRoll !== 0 ? t.pendingRoll : (t.roll || 0);
        }
        function doRoll(clientX, clientY) {
            if (!isDraggingRollRing) return; 
            let currentTeam = uiCurrentTeamId();
            let t = teams[currentTeam]; if (!t) return;
            
            const rect = staticCenter.getBoundingClientRect(); let currentMouseAngle = Math.atan2(clientX - (rect.left + rect.width / 2), -(clientY - (rect.top + rect.height / 2)));
            let deltaAngle = currentMouseAngle - initialMouseAngle; if (deltaAngle > Math.PI) deltaAngle -= Math.PI * 2; if (deltaAngle < -Math.PI) deltaAngle += Math.PI * 2;
            let angle = initialRingRoll + deltaAngle;
            if (!GameContext.stateMachine.setRollInput(currentTeam, angle)) return;
            angle = t.pendingRoll || 0;
            
            rollRing.style.transform = `translate(-50%, -50%) rotate(${angle}rad)`; 
            uiRefreshPreview(t);
        }
        function endRoll() { isDraggingRollRing = false; }

        rollRing.addEventListener('mousedown', (e) => startRoll(e.clientX, e.clientY, e));
        window.addEventListener('mousemove', (e) => doRoll(e.clientX, e.clientY));
        window.addEventListener('mouseup', endRoll);
        rollRing.addEventListener('touchstart', (e) => { if (e.cancelable) e.preventDefault(); startRoll(e.touches[0].clientX, e.touches[0].clientY, e); }, { passive: false });
        window.addEventListener('touchmove', (e) => { if (isDraggingRollRing) { if (e.cancelable) e.preventDefault(); doRoll(e.touches[0].clientX, e.touches[0].clientY); } }, { passive: false });
        window.addEventListener('touchend', endRoll);
    }

    window.updateDashboardUI = updateDashboardUI;
});

function startJoystickDrag(e) { 
    let currentTeam = uiCurrentTeamId(); 
    let t = teams[currentTeam]; 
    if (!t || t.aiEnabled || t.isDestroyed || GameContext.isAnimating() || t.ready) return; 
    isDraggingJoystick = true; updateJoystickPosition(e); 
}
function doJoystickDrag(e) { if (!isDraggingJoystick) return; updateJoystickPosition(e); }
function endJoystickDrag() { isDraggingJoystick = false; }

function updateJoystickPosition(e) {
    const joyZone = document.getElementById('joystick-zone'); const joyHandle = document.getElementById('joystick-handle');
    if (!joyZone || !joyHandle) return;
    const rect = joyZone.getBoundingClientRect(); const centerX = rect.left + rect.width / 2; const centerY = rect.top + rect.height / 2; const maxRadius = rect.width / 2 - 15; 
    let dx = e.clientX - centerX; let dy = e.clientY - centerY; let dist = Math.sqrt(dx * dx + dy * dy);
    if (dist > maxRadius) { dx = (dx / dist) * maxRadius; dy = (dy / dist) * maxRadius; dist = maxRadius; }
    joyHandle.style.transform = `translate(${dx}px, ${dy}px)`;
    let currentTeam = uiCurrentTeamId();
    let t = teams[currentTeam];
    if (t) { 
        if (t.aiEnabled) return;
        GameContext.stateMachine.setJoystickInput(currentTeam, dx / maxRadius, -dy / maxRadius);
        uiRefreshPreview(t); 
    }
}

function resetJoystickUI() { const joyHandle = document.getElementById('joystick-handle'); if (joyHandle) joyHandle.style.transform = `translate(0px, 0px)`; }


function updateDashboardUI(teamObj) {
    let currentTeam = uiCurrentTeamId();
    if (!teamObj || teamObj.id !== currentTeam) return;

    // 🚀 5 檔磁吸滑動位置
    let handle = document.getElementById('throttle-handle');
    if (handle) {
        if (teamObj.throttle === 5) handle.style.top = '0%';
        else if (teamObj.throttle === 4) handle.style.top = '25%';
        else if (teamObj.throttle === 3) handle.style.top = '50%';
        else if (teamObj.throttle === 2) handle.style.top = '75%';
        else handle.style.top = '100%';
    }

    // 將各個文字檔亮燈
    document.querySelectorAll('#throttle-track .thr-mark').forEach((el, index) => {
        let level = 5 - index;
        if (teamObj.throttle === level) {
            el.classList.add('mark-active');
        } else {
            el.classList.remove('mark-active');
        }
    });

    let baseAp = (typeof teamObj.ap === 'number' && !isNaN(teamObj.ap)) ? teamObj.ap : 120;
    let costAp = (typeof teamObj.previewCostAp === 'number' && !isNaN(teamObj.previewCostAp)) ? teamObj.previewCostAp : 0;
    let previewAp = Math.max(0, baseAp - costAp);

    let baseHeat = (typeof teamObj.heat === 'number' && !isNaN(teamObj.heat)) ? teamObj.heat : 0;
    let accHeat = (typeof teamObj.previewAccumHeat === 'number' && !isNaN(teamObj.previewAccumHeat)) ? teamObj.previewAccumHeat : 0;
    let previewHeat = Math.min(100, baseHeat + accHeat);

    let apVal = document.getElementById('hud-val-ap'); let apNeedle = document.getElementById('needle-ap');
    if (apVal) apVal.innerText = Math.floor(previewAp);
    // 🌟 解鎖 AP 指針上限到 250
    if (apNeedle) {
        let maxGaugeAP = 250; let deg = -90 + (previewAp / maxGaugeAP) * 180; if (isNaN(deg)) deg = -90; deg = Math.max(-90, Math.min(90, deg));
        let theta = deg * Math.PI / 180; let x2 = 50 + 28 * Math.sin(theta); let y2 = 50 - 28 * Math.cos(theta);
        apNeedle.setAttribute('x2', x2); apNeedle.setAttribute('y2', y2); apNeedle.style.transform = ''; 
    }

    let heatVal = document.getElementById('hud-val-heat'); let heatNeedle = document.getElementById('needle-heat');
    if (heatVal) heatVal.innerText = Math.floor(previewHeat);
    // 🌟 指針上限調整至 100 滿表
    if (heatNeedle) {
        let maxGaugeHeat = 100; let deg = -90 + (previewHeat / maxGaugeHeat) * 180; if (isNaN(deg)) deg = -90; deg = Math.max(-90, Math.min(90, deg));
        let theta = deg * Math.PI / 180; let x2 = 50 + 28 * Math.sin(theta); let y2 = 50 - 28 * Math.cos(theta);
        heatNeedle.setAttribute('x2', x2); heatNeedle.setAttribute('y2', y2); heatNeedle.style.transform = ''; 
    }

    let hpFill = document.getElementById('hud-hp-fill-vertical');
    if (hpFill) {
        let currentHp = (typeof teamObj.hp === 'number' && !isNaN(teamObj.hp)) ? teamObj.hp : 100;
        let maxHp = (typeof MAX_HP !== 'undefined' && !isNaN(MAX_HP)) ? MAX_HP : 100;
        let hpPercent = Math.max(0, Math.min(100, (currentHp / maxHp) * 100)); if (isNaN(hpPercent)) hpPercent = 100;
        hpFill.style.height = `${hpPercent}%`;
        if (hpPercent < 30) { hpFill.style.backgroundColor = '#ff1100'; hpFill.style.boxShadow = '0 0 10px #ff1100'; } 
        else { let tColor = teamObj.id === 'red' ? '#ff0055' : '#00bcd4'; hpFill.style.backgroundColor = tColor; hpFill.style.boxShadow = `0 0 10px ${tColor}`; }
    }

    let isLocked = false; const enemyObj = teamObj.id === 'red' ? teams.blue : teams.red;
    if (teamObj.wrapper && enemyObj.wrapper && !enemyObj.isDestroyed) {
        let distance = teamObj.wrapper.position.distanceTo(enemyObj.wrapper.position); let forward = new THREE.Vector3(0, 0, 1).applyQuaternion(teamObj.wrapper.quaternion).normalize(); let angle = forward.angleTo(new THREE.Vector3().subVectors(enemyObj.wrapper.position, teamObj.wrapper.position).normalize());
        isLocked = teamObj.weapon === 'gun' ? (distance <= 35 && angle <= Math.PI/12) : (distance <= 60 && angle <= Math.PI/12);
    }

    let elSmsContent = document.getElementById('sms-text-content');
    if (elSmsContent) {
        let wpnName = teamObj.weapon === 'gun' ? '機砲' : '飛彈'; let statusText = '[就緒]';
        if (teamObj.wpnQueued) { statusText = '[已排程]'; } 
        else if (teamObj.weapon === 'missile') {
            let armedCount = teamObj.pylons ? teamObj.pylons.filter(p => p.state === 'armed').length : 0; let poweringCount = teamObj.pylons ? teamObj.pylons.filter(p => p.state === 'powering').length : 0;
            statusText = armedCount > 0 ? (isLocked ? '[已鎖定]' : '[就緒]') : (poweringCount > 0 ? '[開機中]' : '[未通電]');
        } else { statusText = isLocked ? '[已鎖定]' : '[就緒]'; wpnName = `機砲 [INF]`; }
        elSmsContent.innerText = `狀態 ${statusText} ${wpnName}`;
    }

    if (teamObj.pylons) {
        teamObj.pylons.forEach(p => {
            let stick = document.getElementById(`pylon-stick-${p.id}`); 
            if (stick) {
                stick.className = 'pylon-stick';
                if (p.state === 'empty') { stick.style.background = '#ff0033'; stick.style.boxShadow = '0 0 10px #ff0033'; } 
                else if (p.state === 'powering') { stick.style.background = '#ffaa00'; stick.style.boxShadow = '0 0 12px #ffaa00'; } 
                else if (p.state === 'armed') { stick.style.background = '#00ff88'; stick.style.boxShadow = '0 0 15px #00ff88'; } 
                else { stick.style.background = '#222'; stick.style.boxShadow = 'inset 0 2px 4px #000'; }
            }
        });
    }

    // 🌟 Flare 亮燈
    const btnFlare = document.getElementById('btn-flare');
    if (btnFlare) {
        if (teamObj.flareAmmo <= 0) { 
            btnFlare.className = 'sms-top-btn'; 
            btnFlare.innerText = 'FLARE [0]'; 
            btnFlare.style.color = '#555'; 
            btnFlare.style.borderColor = '#333'; 
            btnFlare.style.background = '#111';
            btnFlare.style.boxShadow = 'none';
        } 
        else if (teamObj.flaresArmed) { 
            btnFlare.className = 'sms-top-btn'; 
            btnFlare.innerText = `FLARE [${teamObj.flareAmmo}]`; 
            btnFlare.style.color = '#fff'; 
            btnFlare.style.borderColor = '#ff9800'; 
            btnFlare.style.background = '#ff6600'; 
            btnFlare.style.boxShadow = '0 0 12px #ff9800';
        } 
        else { 
            btnFlare.className = 'sms-top-btn'; 
            btnFlare.innerText = `FLARE [${teamObj.flareAmmo}]`; 
            btnFlare.style.color = '#ff9800'; 
            btnFlare.style.borderColor = '#ff9800'; 
            btnFlare.style.background = '#111'; 
            btnFlare.style.boxShadow = 'none';
        } 
    }

    // 🌟 雙陣營獨立按鈕狀態更新
    ['red', 'blue'].forEach(id => {
        let btnEngage = document.getElementById(`btn-engage-${id}`);
        let t = teams[id];
        if (btnEngage && t) {
            if (t.aiEnabled) {
                const action = t.aiLastAction;
                const detail = action ? ` | THR ${action.throttle || '-'} | ${action.weapon ? action.weapon.toUpperCase() : 'GUN'}` : '';
                btnEngage.innerText = `${t.aiStatusText || 'NPC: 待機中'}${detail}`;
                btnEngage.style.borderColor = '#ffbb00';
                btnEngage.style.color = '#ffbb00';
                btnEngage.style.boxShadow = '0 0 10px rgba(255,187,0,0.65), inset 0 0 5px rgba(255,187,0,0.35)';
                btnEngage.style.cursor = 'pointer';
                btnEngage.title = '點擊展開/收合 AI 決策樹';
            } else if (t.ready) { 
                btnEngage.innerText = '待命中'; 
                // 亮起陣營專屬發光色
                let glowColor = id === 'red' ? '#ff0055' : '#00bcd4';
                btnEngage.style.borderColor = glowColor; 
                btnEngage.style.color = glowColor;
                btnEngage.style.boxShadow = `0 0 10px ${glowColor}, inset 0 0 5px ${glowColor}`;
                btnEngage.style.cursor = 'pointer';
                btnEngage.title = '';
            } else { 
                btnEngage.innerText = '規劃中'; 
                // 回復樸素狀態
                btnEngage.style.borderColor = '#aaa'; 
                btnEngage.style.color = '#fff';
                btnEngage.style.boxShadow = 'none';
                btnEngage.style.cursor = 'pointer';
                btnEngage.title = '';
            }
        }
    });
    uiRefreshAIDebugPanel();
}

function showSMSAlert(text, color) {
    let elSmsContent = document.getElementById('sms-text-content');
    if (elSmsContent) {
        elSmsContent.innerText = text; elSmsContent.style.color = color || '#00ff88';
        if(window.smsAlertTimeout) clearTimeout(window.smsAlertTimeout);
        window.smsAlertTimeout = setTimeout(() => { 
            let currentTeam = uiCurrentTeamId(); 
            let t = teams[currentTeam]; 
            if(t) { elSmsContent.style.color = '#ffeb3b'; updateDashboardUI(t); } 
        }, 1800);
    }
}

window.addEventListener('EnginePhaseChanged', (e) => {
    const data = e.detail;
    let lockScreen = document.getElementById('combat-lock-screen');
    let dashboard = document.getElementById('ui-dashboard');
    let repStatus = document.getElementById('replay-status');
    let repSlider = document.getElementById('replay-slider');

    switch(data.phase) {
        case 'calculating':
            uiClearAutoAIBattleTimer();
            if(lockScreen) lockScreen.style.display = 'block';
            if(dashboard) { dashboard.style.pointerEvents = 'none'; dashboard.style.opacity = '0.2'; }
            if(repStatus) repStatus.innerText = "狀態: 運算中";
            break;
        case 'playing':
            uiClearAutoAIBattleTimer();
            if(lockScreen) lockScreen.style.display = 'none';
            if(repStatus) repStatus.innerText = "狀態: 播放中";
            if(repSlider) { 
                repSlider.min = 1; 
                repSlider.max = data.maxLog + 0.99; 
                repSlider.step = 0.01; 
                repSlider.disabled = false; 
            }
            break;
        case 'planning':
            if(lockScreen) lockScreen.style.display = 'none';
            if(dashboard) { dashboard.style.pointerEvents = 'auto'; dashboard.style.opacity = '1.0'; }
            if(repStatus) { repStatus.innerText = "狀態: 戰術規劃中"; repStatus.style.color = "#aaa"; }
            uiShowPhaseBanner(`ROUND ${data.turn}<br><span style="font-size: 20px; color: #eee; letter-spacing: 4px; text-shadow: 2px 2px 4px #000;">戰術規劃階段</span>`);
            if (uiAreBothTeamsAI()) {
                uiScheduleBothAITurn();
            } else {
                uiClearAutoAIBattleTimer();
            }
            break;
        case 'game_over':
            uiClearAutoAIBattleTimer();
            if(lockScreen) lockScreen.style.display = 'none';
            if(dashboard) { dashboard.style.pointerEvents = 'auto'; dashboard.style.opacity = '1.0'; }
            if(repStatus) { repStatus.innerText = `狀態: 戰鬥結束 - ${data.winner || ''}`; repStatus.style.color = "#ffeb3b"; }
            if(repSlider) {
                repSlider.min = 1;
                repSlider.max = (typeof battleLog !== 'undefined' ? (battleLog.length + 0.99) : 1.99);
                repSlider.step = 0.01;
                repSlider.disabled = false;
            }
            uiShowPhaseBanner(`<span style="font-size: 40px; color: #ffeb3b; text-shadow: 2px 2px 10px #ff0000;">ENGAGEMENT OVER</span><br><span style="font-size: 24px; color: #fff;">${data.winner || 'RESULT UNKNOWN'}</span>`, true);
            showSMSAlert(`戰鬥結束：${data.winner || 'RESULT UNKNOWN'}`, '#ffeb3b');
            break;
    }
    uiRefreshAIDebugPanel();
});