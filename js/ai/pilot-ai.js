// ============================================================================
// pilot-ai.js - MVP NPC Pilot (FSM + lightweight utility)
// ============================================================================

window.AirArenaAI = {
    // Per-team memory used for non-cheating constant-velocity estimates.
    trackMemory: {},
    contactMemory: {},
    loopMemory: {},
    lowAltRecoveryMemory: {},
    postGroundRecoveryMemory: {},
    weaponRangeMemory: {},
    brakeTurnMemory: {},
    urbanAvoidMemory: {},
    raycaster: new THREE.Raycaster(),
    tuningDefaults: null,

    getBuiltinDefaults() {
        if (window.AIR_ARENA_AI_DEFAULTS) return { ...window.AIR_ARENA_AI_DEFAULTS };
        return {
            energyCriticalAp: 52,
            lowAp: 65,
            stallPitchThreshold: 0.16,
            minRecoverAlt: 22,
            stallRecoverBonus: 7.5,
            climbPenalty: 6.2,
            gunRange: 42,
            gunAngle: 22,
            missileMinRange: 34,
            missileMaxRange: 100,
            missileAngle: 27,
            interceptTurnGain: 0.22,
            recoverPitchBias: -0.2,
            hybridAggression: 0.55,
            combatBandMin: 35,
            combatBandMax: 92,
            combatBandHardMax: 108
        };
    },

    getTuning() {
        const external = (typeof window !== 'undefined' && window.AIR_ARENA_AI_TUNING) ? window.AIR_ARENA_AI_TUNING : {};
        return { ...this.getBuiltinDefaults(), ...(external || {}) };
    },

    clamp(value, min, max) {
        return Math.max(min, Math.min(max, value));
    },

    toVector3(raw) {
        return raw ? new THREE.Vector3(raw.x, raw.y, raw.z) : new THREE.Vector3();
    },

    getEnemyId(teamId) {
        return teamId === 'red' ? 'blue' : 'red';
    },

    getCombatAltitudeProfile(altitude, tuning = this.getTuning()) {
        const bandMin = Number(tuning.combatBandMin || 35);
        const bandMax = Number(tuning.combatBandMax || 92);
        const bandHard = Number(tuning.combatBandHardMax || 108);
        const alt = Number(altitude || 0);
        const excess = Math.max(0, alt - bandMax);
        const hardExcess = Math.max(0, alt - bandHard);
        const needsLevelOut = alt >= bandHard || (alt >= bandMax + 2);
        const needsSoftCap = alt >= bandMax - 2;
        let zone = 'in-band';
        if (alt < bandMin) zone = 'below-band';
        else if (alt >= bandHard) zone = 'hard-high';
        else if (alt >= bandMax) zone = 'high';
        return {
            bandMin,
            bandMax,
            bandHard,
            excess,
            hardExcess,
            needsLevelOut,
            needsSoftCap,
            zone,
            levelOutJoyY: alt >= bandHard ? -0.42 : (alt >= bandMax + 18 ? -0.32 : -0.2),
            levelOutPitch: alt >= bandHard ? 0.34 : 0.22
        };
    },

    shouldAllowUrbanClimb(altitude, coverInfo = {}, denseUrban = false, tuning = this.getTuning()) {
        const profile = this.getCombatAltitudeProfile(altitude, tuning);
        const alt = Number(altitude || 0);
        if (coverInfo.collisionRisk === 'high') return true;
        if (alt < profile.bandMin + 4) return true;
        if (alt < profile.bandMin + 14 && coverInfo.collisionRisk === 'medium' && alt < 52) return true;
        return false;
    },

    adjustActionForCombatBand(action, altitude, coverInfo = {}, tuning = this.getTuning()) {
        if (!action || typeof action.joyY !== 'number') return action;
        const profile = this.getCombatAltitudeProfile(altitude, tuning);
        const climbExempt = new Set([
            'emergencyPullUp',
            'emergencyRecoverLock',
            'postGroundClimbOut',
            'groundAvoid',
            'obstacleEmergencyEscape',
            'obstacleEnergyClimb',
            'terrainEscape',
            'altitudeBandLevelOut'
        ]);
        if (climbExempt.has(action.state)) return action;
        if (altitude < profile.bandMin && action.joyY > 0) return action;
        if (coverInfo.collisionRisk === 'high' && altitude < profile.bandMax + 12) return action;
        if (profile.needsLevelOut && action.joyY > 0) {
            action.joyY = Math.min(action.joyY, profile.levelOutJoyY);
        } else if (profile.needsSoftCap && action.joyY > 0.08 && coverInfo.collisionRisk !== 'high') {
            action.joyY = this.clamp(action.joyY * 0.15, -0.22, 0.06);
        } else if (altitude > profile.bandMax && action.joyY > 0) {
            action.joyY = Math.min(action.joyY, -0.08);
        }
        return action;
    },

    getTrackKey(teamId) {
        return `${teamId}->${this.getEnemyId(teamId)}`;
    },

    getContactKey(teamId) {
        return `${teamId}|contact`;
    },

    updateContactMemory(teamId, payload) {
        const key = this.getContactKey(teamId);
        this.contactMemory[key] = {
            ...(this.contactMemory[key] || {}),
            ...payload
        };
        return this.contactMemory[key];
    },

    getContactMemory(teamId) {
        return this.contactMemory[this.getContactKey(teamId)] || null;
    },

    getLoopKey(teamId) {
        return `${teamId}|loop`;
    },

    updateLoopMemory(teamId, payload) {
        const key = this.getLoopKey(teamId);
        this.loopMemory[key] = {
            ...(this.loopMemory[key] || {}),
            ...payload
        };
        return this.loopMemory[key];
    },

    evaluateLoopTrap(teamId, distance, angleDeg, localX, turnNo = 1) {
        const key = this.getLoopKey(teamId);
        const prev = this.loopMemory[key] || null;
        let loopCount = prev ? Number(prev.loopCount || 0) : 0;
        if (prev && Number.isFinite(prev.distance) && Number.isFinite(prev.angleDeg) && Number.isFinite(prev.localX)) {
            const distDelta = Math.abs(distance - prev.distance);
            const angleDelta = Math.abs(angleDeg - prev.angleDeg);
            const localXDelta = Math.abs(localX - prev.localX);
            const circleLikely = distance < 95 && distDelta < 4.5 && angleDelta < 9 && localXDelta < 0.35;
            if (circleLikely) loopCount += 1;
            else loopCount = Math.max(0, loopCount - 1);
        }
        this.updateLoopMemory(teamId, { distance, angleDeg, localX, loopCount, turnNo });
        return {
            loopCount,
            loopTrap: loopCount >= 3
        };
    },

    updateLowAltRecoveryLock(teamId, altitude, turnNo = 1) {
        const key = `${teamId}|lowAltRecover`;
        const prev = this.lowAltRecoveryMemory[key] || { untilTurn: -1 };
        let untilTurn = Number(prev.untilTurn || -1);
        if (altitude < 6) {
            untilTurn = Math.max(untilTurn, turnNo + 1);
        }
        const active = turnNo <= untilTurn;
        this.lowAltRecoveryMemory[key] = { untilTurn };
        return { active, untilTurn };
    },

    updatePostGroundRecoveryLock(teamId, altitude, forwardY, turnNo = 1) {
        const key = `${teamId}|postGroundRecover`;
        const prev = this.postGroundRecoveryMemory[key] || { untilTurn: -1 };
        let untilTurn = Number(prev.untilTurn || -1);
        if (altitude < 10 || (altitude < 24 && forwardY < -0.25)) {
            untilTurn = Math.max(untilTurn, turnNo + 2);
        }
        const active = turnNo <= untilTurn;
        this.postGroundRecoveryMemory[key] = { untilTurn };
        return { active, untilTurn };
    },

    getBrakeTurnMemory(teamId) {
        return this.brakeTurnMemory[teamId] || { lastTurn: -99 };
    },

    markBrakeTurn(teamId, turnNo = 1) {
        this.brakeTurnMemory[teamId] = { lastTurn: turnNo };
    },

    isDenseUrbanContext(arenaMode, obstacles) {
        const count = Array.isArray(obstacles) ? obstacles.length : 0;
        return arenaMode === 'dense-urban' || arenaMode === 'obstacle-stress' || count >= 8;
    },

    buildUrbanRouteContinuation(base, candidate, team, altitude, stepIndex) {
        const scale = stepIndex === 1 ? 0.72 : 0.58;
        return {
            ...base,
            state: `${candidate.state}Continue${stepIndex}`,
            throttle: candidate.brakeTurn ? (team.heat > 78 ? 3 : 5) : candidate.throttle,
            joyX: this.clamp((candidate.joyX || 0) * scale, -0.82, 0.82),
            joyY: this.clamp(
                Math.max(candidate.joyY || 0, altitude < 35 ? 0.24 : 0.1),
                -0.15,
                0.72
            ),
            roll: this.clamp((candidate.roll || 0) * (stepIndex === 1 ? 0.7 : 0.55), -Math.PI / 8, Math.PI / 8),
            reason: 'Urban planner continuation'
        };
    },

    pickUrbanRoute(teamId, ctx, debugBase, tree) {
        const urbanRoute = this.planUrbanRoute(teamId, ctx);
        if (!urbanRoute) return null;
        const urbanMode = urbanRoute.state;
        tree.push(`urbanRouteGate: selected=${urbanRoute.urbanRoute.source} score=${urbanRoute.urbanRoute.score} nb=${urbanRoute.urbanRoute.nearestBuilding}`);
        return this.withDebug({
            ...urbanRoute,
            weapon: 'gun',
            queueAction: 'none',
            ready: true,
            reason: urbanRoute.reason || 'WEGO urban route planner selected a safe multi-step route'
        }, debugBase, [...tree, `selected: ${urbanMode}(${urbanRoute.urbanRoute.source})`], urbanMode);
    },

    getUrbanAvoidMemory(teamId) {
        return this.urbanAvoidMemory[teamId] || { side: 0, untilTurn: -1 };
    },

    updateUrbanAvoidMemory(teamId, side, turnNo = 1, holdTurns = 4) {
        const stableSide = Math.sign(side || 0);
        if (!stableSide) return this.getUrbanAvoidMemory(teamId);
        this.urbanAvoidMemory[teamId] = {
            side: stableSide,
            untilTurn: turnNo + holdTurns
        };
        return this.urbanAvoidMemory[teamId];
    },

    evaluateSensorContact(teamId, selfPos, selfForward, enemyPos, enemyForward, turnNo = 1) {
        const distance = selfPos.distanceTo(enemyPos);
        const toEnemy = enemyPos.clone().sub(selfPos);
        const toEnemyNorm = toEnemy.lengthSq() > 0.0001 ? toEnemy.clone().normalize() : new THREE.Vector3(0, 0, 1);
        const angleDeg = selfForward.angleTo(toEnemyNorm) * 180 / Math.PI;
        const losBlocked = this.hasObstacleBetween(selfPos, enemyPos);
        const enemyAspectDeg = enemyForward.angleTo(selfPos.clone().sub(enemyPos).normalize()) * 180 / Math.PI;

        // Simple sensing model: radar gives medium-range awareness while visual
        // remains angle-sensitive and LOS-dependent.
        const radarRange = 155;
        const visualRange = 120;
        const radarContact = distance <= radarRange && (!losBlocked || distance < 58);
        const visualContact = distance <= visualRange && angleDeg < 78 && !losBlocked;
        const closeMergeContact = distance < 32;
        const seenNow = radarContact || visualContact || closeMergeContact;

        const prev = this.getContactMemory(teamId);
        let memoryTurnsLeft = prev ? Number(prev.memoryTurnsLeft || 0) : 0;
        if (seenNow) {
            memoryTurnsLeft = losBlocked ? 3 : 5;
            this.updateContactMemory(teamId, {
                turn: turnNo,
                lastSeenPos: enemyPos.clone(),
                lastSeenForward: enemyForward.clone(),
                memoryTurnsLeft,
                seenNow: true
            });
        } else if (prev) {
            memoryTurnsLeft = Math.max(0, memoryTurnsLeft - 1);
            this.updateContactMemory(teamId, {
                ...prev,
                memoryTurnsLeft,
                seenNow: false
            });
        }

        const memory = this.getContactMemory(teamId);
        const hasMemory = !!(memory && memory.lastSeenPos && memory.memoryTurnsLeft > 0);
        const hasContact = seenNow || hasMemory;

        return {
            hasContact,
            seenNow,
            hasMemory,
            distance: Number(distance.toFixed(1)),
            angleDeg: Number(angleDeg.toFixed(1)),
            enemyAspectDeg: Number(enemyAspectDeg.toFixed(1)),
            losBlocked,
            radarContact,
            visualContact,
            closeMergeContact,
            memoryTurnsLeft,
            memoryPos: hasMemory ? memory.lastSeenPos.clone() : null,
            memoryForward: hasMemory && memory.lastSeenForward ? memory.lastSeenForward.clone() : null
        };
    },

    updateWeaponRangeMode(teamId, distance) {
        const prev = this.weaponRangeMemory[teamId] || 'missile';
        let next = prev;
        // Hysteresis: avoid rapid toggle near boundary
        if (prev === 'gun') {
            if (distance > 65) next = 'missile';
        } else {
            if (distance < 50) next = 'gun';
        }
        this.weaponRangeMemory[teamId] = next;
        return next;
    },

    getObstacles() {
        if (typeof GameContext !== 'undefined' && GameContext.three && Array.isArray(GameContext.three.obstacles)) {
            return GameContext.three.obstacles;
        }
        if (typeof window !== 'undefined' && Array.isArray(window.obstacles)) return window.obstacles;
        return [];
    },

    hasObstacleBetween(fromPos, toPos) {
        const obstacles = this.getObstacles();
        if (!obstacles || obstacles.length === 0) return false;
        const dir = toPos.clone().sub(fromPos);
        const dist = dir.length();
        if (dist < 0.001) return false;
        this.raycaster.set(fromPos, dir.normalize());
        this.raycaster.near = 0.1;
        this.raycaster.far = dist;
        const hits = this.raycaster.intersectObjects(obstacles, true);
        return hits.length > 0 && hits[0].distance < dist;
    },

    actionToCommand(team, action) {
        const acConfig = (typeof CONFIG !== 'undefined' && CONFIG.aircrafts) ? CONFIG.aircrafts[team.type || 'mig21'] : null;
        const maxYaw = acConfig ? acConfig.maxYaw : Math.PI / 4;
        const maxPitch = acConfig ? acConfig.maxPitch : Math.PI / 3;
        const maxRoll = acConfig ? acConfig.maxRoll : Math.PI / 4;
        const joyX = typeof action.joyX === 'number' ? action.joyX : (team.joyX || 0);
        const joyY = typeof action.joyY === 'number' ? action.joyY : (team.joyY || 0);
        const yawCmd = typeof action.yawCmd === 'number' ? action.yawCmd : null;
        const pitchCmd = typeof action.pitchCmd === 'number' ? action.pitchCmd : null;
        let roll = typeof action.roll === 'number' ? action.roll : joyX * (Math.PI / 4);
        if (team.gLimiterOn) roll = this.clamp(roll, -maxRoll, maxRoll);
        return {
            yaw: yawCmd !== null ? this.clamp(yawCmd, -maxYaw, maxYaw) : this.clamp(-(joyX * maxYaw), -maxYaw, maxYaw),
            pitch: pitchCmd !== null ? this.clamp(pitchCmd, -maxPitch, maxPitch) : this.clamp(-(joyY * maxPitch), -maxPitch, maxPitch),
            roll,
            throttle: action.throttle || team.throttle || 4,
            fire: action.queueAction || 'none'
        };
    },

    evaluateActionSafety(teamId, action, continuationActions = []) {
        const team = (typeof GameContext !== 'undefined' && GameContext.getTeam) ? GameContext.getTeam(teamId) : null;
        const enemy = (typeof GameContext !== 'undefined' && GameContext.getTeam) ? GameContext.getTeam(this.getEnemyId(teamId)) : null;
        if (!team || !team.wrapper || typeof simulateFlight !== 'function') {
            return { score: 0, safe: true, minAltitude: null, buildingHit: false, finalAP: null };
        }

        const commands = [action, ...continuationActions].map((item) => this.actionToCommand(team, item));
        const sim = simulateFlight(team, commands);
        const points = sim.points || [];
        const obstacles = this.getObstacles();
        let minAltitude = Infinity;
        let buildingHit = false;
        let nearestBuilding = Infinity;
        const box = new THREE.Box3();
        const clamped = new THREE.Vector3();

        for (let i = 0; i < points.length; i++) {
            minAltitude = Math.min(minAltitude, points[i].y);
            for (let j = 0; j < obstacles.length; j++) {
                box.setFromObject(obstacles[j]);
                box.clampPoint(points[i], clamped);
                nearestBuilding = Math.min(nearestBuilding, clamped.distanceTo(points[i]));
                if (i > 2 && box.containsPoint(points[i])) buildingHit = true;
            }
            if (i > 0 && obstacles.length > 0) {
                const move = points[i].clone().sub(points[i - 1]);
                const dist = move.length();
                if (dist > 0.0001) {
                    this.raycaster.set(points[i - 1], move.normalize());
                    this.raycaster.near = 0;
                    this.raycaster.far = dist;
                    if (this.raycaster.intersectObjects(obstacles, true).length > 0) buildingHit = true;
                }
            }
        }

        const finalPos = points.length ? points[points.length - 1] : team.wrapper.position;
        const finalQuat = sim.quats && sim.quats.length ? sim.quats[sim.quats.length - 1] : team.wrapper.quaternion;
        const finalForward = new THREE.Vector3(0, 0, 1).applyQuaternion(finalQuat).normalize();
        const startForward = new THREE.Vector3(0, 0, 1).applyQuaternion(team.wrapper.quaternion).normalize();
        const finalForwardY = finalForward.y;
        const startForwardY = startForward.y;
        let finalAngleDeg = 180;
        if (enemy && enemy.wrapper) {
            const toEnemy = enemy.wrapper.position.clone().sub(finalPos).normalize();
            finalAngleDeg = finalForward.angleTo(toEnemy) * 180 / Math.PI;
        }

        const finalAP = typeof sim.finalAP === 'number' ? sim.finalAP : team.ap;
        let score = 100;
        if (buildingHit) score -= 220;
        if (minAltitude < 3) score -= 220;
        else if (minAltitude < 10) score -= 120;
        else if (minAltitude < 18) score -= 45;
        if (nearestBuilding < 4) score -= 140;
        else if (nearestBuilding < 10) score -= 55;
        if (finalAP < 45) score -= 120;
        else if (finalAP < 55) score -= 45;
        const climbLoopRisk = finalAP < 75 && finalForwardY > 0.28;
        if (climbLoopRisk) score -= 110;
        if (finalAP < 85 && startForwardY > 0.25 && finalForwardY > startForwardY - 0.03) score -= 70;
        score += this.clamp((90 - finalAngleDeg) / 90, -1, 1) * 30;
        if (action.queueAction === 'missile' && action.debug && !action.debug.missileLock) score -= 80;

        return {
            score: Number(score.toFixed(1)),
            safe: score > 0 && !buildingHit && minAltitude >= 3 && finalAP >= 45 && !climbLoopRisk,
            minAltitude: Number((Number.isFinite(minAltitude) ? minAltitude : -1).toFixed(1)),
            buildingHit,
            nearestBuilding: Number((Number.isFinite(nearestBuilding) ? nearestBuilding : -1).toFixed(1)),
            finalAP: Number(finalAP.toFixed(1)),
            finalAngleDeg: Number(finalAngleDeg.toFixed(1)),
            finalForwardY: Number(finalForwardY.toFixed(2)),
            climbLoopRisk
        };
    },

    chooseSafeAction(teamId, action) {
        const team = (typeof GameContext !== 'undefined' && GameContext.getTeam) ? GameContext.getTeam(teamId) : null;
        if (!team) return action;
        const tuning = this.getTuning();
        const base = { weapon: 'gun', queueAction: 'none', ready: true };
        const teamForwardY = team.wrapper ? new THREE.Vector3(0, 0, 1).applyQuaternion(team.wrapper.quaternion).y : 0;
        const lowEnergy = (team.ap || 120) < 75;
        const stallTrapNow = !!team.stalled && teamForwardY > tuning.stallPitchThreshold && !!(team.wrapper && team.wrapper.position && team.wrapper.position.y > tuning.minRecoverAlt);
        const selfPos = team.wrapper && team.wrapper.position ? team.wrapper.position : null;
        const selfForward = team.wrapper ? new THREE.Vector3(0, 0, 1).applyQuaternion(team.wrapper.quaternion).normalize() : null;
        const coverInfo = (selfPos && selfForward) ? this.getCoverInfo(selfPos, selfForward, team.ap || team.speed || 120) : { collisionRisk: 'low', distance: Infinity, forwardDistance: Infinity };
        const obstaclePressure = coverInfo.collisionRisk === 'high' || coverInfo.distance < 10 || coverInfo.forwardDistance < 14;
        const acConfig = (typeof CONFIG !== 'undefined' && CONFIG.aircrafts) ? CONFIG.aircrafts[team.type || 'mig21'] : null;
        const maxPitchCmd = acConfig ? acConfig.maxPitch : Math.PI / 3;
        let candidates = [
            action,
            { ...base, state: 'safetyLevelOut', statusText: 'NPC: 安全預演-放平加速', throttle: team.heat > 78 ? 3 : 5, joyX: 0, joyY: 0.05, roll: 0, reason: 'Safety fallback level-out' },
            { ...base, state: 'safetyShallowClimb', statusText: 'NPC: 安全預演-淺爬升', throttle: team.heat > 78 ? 3 : 4, joyX: 0, joyY: 0.18, roll: 0, reason: 'Safety fallback shallow climb' },
            { ...base, state: 'safetyUnclimb', statusText: 'NPC: 安全預演-放平回能', throttle: team.heat > 78 ? 3 : 4, joyX: 0, joyY: team.wrapper && team.wrapper.position.y > 24 ? -0.08 : 0, roll: 0, reason: 'Safety fallback break climb loop' },
            { ...base, state: 'safetyStallBreakout', statusText: 'NPC: 安全預演-失速改出', throttle: team.heat > 78 ? 4 : 5, joyX: 0, joyY: team.wrapper && team.wrapper.position.y > 38 ? -0.45 : -0.18, pitchCmd: team.wrapper && team.wrapper.position.y > 38 ? Math.PI / 7 : Math.PI / 10, roll: 0, reason: `Safety fallback stall breakout bonus=${Number(tuning.stallRecoverBonus).toFixed(2)}` },
            { ...base, state: 'safetyBreakLeft', statusText: 'NPC: 安全預演-左脫離', throttle: 4, joyX: -0.55, joyY: 0.12, roll: -Math.PI / 6, reason: 'Safety fallback left break' },
            { ...base, state: 'safetyBreakRight', statusText: 'NPC: 安全預演-右脫離', throttle: 4, joyX: 0.55, joyY: 0.12, roll: Math.PI / 6, reason: 'Safety fallback right break' }
        ];
        if (obstaclePressure) {
            const actionTurn = Math.sign(action.joyX || 0);
            const defaultSide = actionTurn || (team.id === 'red' ? 1 : -1);
            const escapePitch = selfPos && selfPos.y < 24 ? 0.72 : 0.52;
            const escapeThrottle = team.heat > 76 ? 4 : 5;
            const escapeRoll = Math.PI / 5.5;
            candidates = [
                action,
                { ...base, state: 'safetyObstacleEscapePrimary', statusText: 'NPC: 安全預演-建築主脫離', throttle: escapeThrottle, joyX: this.clamp(defaultSide * 0.82, -0.9, 0.9), joyY: escapePitch, pitchCmd: -maxPitchCmd * 0.62, roll: this.clamp(defaultSide * escapeRoll, -escapeRoll, escapeRoll), obstacleFallback: true, reason: 'Safety fallback keeps obstacle escape direction' },
                { ...base, state: 'safetyObstacleEscapeOpposite', statusText: 'NPC: 安全預演-建築反向脫離', throttle: escapeThrottle, joyX: this.clamp(-defaultSide * 0.82, -0.9, 0.9), joyY: escapePitch, pitchCmd: -maxPitchCmd * 0.62, roll: this.clamp(-defaultSide * escapeRoll, -escapeRoll, escapeRoll), obstacleFallback: true, reason: 'Safety fallback tries opposite side of obstacle' },
                { ...base, state: 'safetyObstacleClimbOut', statusText: 'NPC: 安全預演-建築爬升脫離', throttle: escapeThrottle, joyX: this.clamp(defaultSide * 0.28, -0.35, 0.35), joyY: selfPos && selfPos.y < 22 ? 0.9 : 0.68, pitchCmd: -maxPitchCmd * 0.78, roll: this.clamp(defaultSide * Math.PI / 12, -Math.PI / 12, Math.PI / 12), obstacleFallback: true, reason: 'Safety fallback climb out of obstacle envelope' },
                ...candidates.slice(1)
            ];
        }
        const originalEval = this.evaluateActionSafety(teamId, action);
        const protectedStates = new Set([
            'emergencyPullUp',
            'emergencyRecoverLock',
            'postGroundClimbOut',
            'obstacleEmergencyEscape',
            'terrainEscape',
            'groundAvoid',
            'collisionAvoid',
            'obstacleDisengage',
            'obstacleEnergyClimb',
            'urbanPreemptiveAvoid',
            'urbanBrakeTurn',
            'urbanClimbingTurn',
            'urbanRouteEscape',
            'altitudeBandLevelOut',
            'stallBreakout',
            'stallRecoverNoRoll',
            'energyRecover',
            'recover',
            'manualEvadeRecover'
        ]);
        if (protectedStates.has(action.state) && !originalEval.buildingHit) {
            action.debug = {
                ...(action.debug || {}),
                safety: {
                    selected: action.state || 'unknown',
                    original: action.state || 'unknown',
                    score: originalEval.score,
                    minAlt: originalEval.minAltitude,
                    finalAP: originalEval.finalAP,
                    nearestBuilding: originalEval.nearestBuilding,
                    buildingHit: originalEval.buildingHit,
                    overridden: false,
                    protected: true
                },
                tree: [
                    ...((action.debug && Array.isArray(action.debug.tree)) ? action.debug.tree : []),
                    `safetyEval: protected=${action.state || 'unknown'} score=${originalEval.score} minAlt=${originalEval.minAltitude} ap=${originalEval.finalAP} override=false`
                ]
            };
            return action;
        }
        if (!stallTrapNow && originalEval.safe && originalEval.score > 20) {
            action.debug = {
                ...(action.debug || {}),
                safety: {
                    selected: action.state || 'unknown',
                    original: action.state || 'unknown',
                    score: originalEval.score,
                    minAlt: originalEval.minAltitude,
                    finalAP: originalEval.finalAP,
                    nearestBuilding: originalEval.nearestBuilding,
                    buildingHit: originalEval.buildingHit,
                    overridden: false
                },
                tree: [
                    ...((action.debug && Array.isArray(action.debug.tree)) ? action.debug.tree : []),
                    `safetyEval: selected=${action.state || 'unknown'} score=${originalEval.score} minAlt=${originalEval.minAltitude} ap=${originalEval.finalAP} override=false`
                ]
            };
            return action;
        }

        let bestAction = action;
        let bestEval = originalEval;
        candidates.slice(1).forEach(candidate => {
            if (candidate.state === 'safetyShallowClimb' && lowEnergy && teamForwardY > 0.2) return;
            if (stallTrapNow && !['safetyStallBreakout', 'safetyUnclimb', 'safetyLevelOut'].includes(candidate.state)) return;
            const continuation = candidate.obstacleFallback
                ? [{
                    ...base,
                    state: `${candidate.state}Continue`,
                    throttle: team.heat > 78 ? 3 : 5,
                    joyX: this.clamp((candidate.joyX || 0) * 0.45, -0.45, 0.45),
                    joyY: this.clamp((candidate.joyY || 0) * 0.7, 0.08, 0.5),
                    pitchCmd: -maxPitchCmd * 0.38,
                    roll: this.clamp((candidate.roll || 0) * 0.45, -Math.PI / 10, Math.PI / 10),
                    reason: 'Obstacle safety continuation'
                }]
                : [];
            const safety = this.evaluateActionSafety(teamId, candidate, continuation);
            if (!bestEval || safety.score > bestEval.score) {
                bestEval = safety;
                bestAction = candidate;
            }
        });

        if (protectedStates.has(action.state) && bestAction !== action && !bestAction.obstacleFallback && bestEval && !bestEval.safe) {
            action.debug = {
                ...(action.debug || {}),
                safety: {
                    selected: action.state || 'unknown',
                    original: action.state || 'unknown',
                    score: originalEval.score,
                    minAlt: originalEval.minAltitude,
                    finalAP: originalEval.finalAP,
                    nearestBuilding: originalEval.nearestBuilding,
                    buildingHit: originalEval.buildingHit,
                    overridden: false,
                    overrideRejected: bestAction.state || 'unknown'
                },
                tree: [
                    ...((action.debug && Array.isArray(action.debug.tree)) ? action.debug.tree : []),
                    `safetyEval: rejectedUnsafeOverride=${bestAction.state || 'unknown'} score=${bestEval.score} keep=${action.state || 'unknown'}`
                ]
            };
            return action;
        }

        const chosen = bestAction === action ? action : {
            ...bestAction,
            debug: action.debug,
            safetyOverrideFrom: action.state || 'unknown'
        };
        chosen.debug = {
            ...(action.debug || {}),
            safety: {
                selected: chosen.state || 'unknown',
                original: action.state || 'unknown',
                score: bestEval ? bestEval.score : null,
                minAlt: bestEval ? bestEval.minAltitude : null,
                finalAP: bestEval ? bestEval.finalAP : null,
                nearestBuilding: bestEval ? bestEval.nearestBuilding : null,
                buildingHit: bestEval ? bestEval.buildingHit : false,
                overridden: bestAction !== action
            },
            tree: [
                ...((action.debug && Array.isArray(action.debug.tree)) ? action.debug.tree : []),
                `safetyEval: selected=${chosen.state || 'unknown'} score=${bestEval ? bestEval.score : 'n/a'} minAlt=${bestEval ? bestEval.minAltitude : 'n/a'} ap=${bestEval ? bestEval.finalAP : 'n/a'} override=${bestAction !== action}`
            ]
        };
        return chosen;
    },

    chooseUrbanAvoidSide(teamId, ctx = {}) {
        const team = (typeof GameContext !== 'undefined' && GameContext.getTeam) ? GameContext.getTeam(teamId) : null;
        if (!team) return ctx.defaultSide || 1;
        const base = { weapon: 'gun', queueAction: 'none', ready: true };
        const altitude = Number(ctx.altitude || (team.wrapper && team.wrapper.position ? team.wrapper.position.y : 40));
        const heat = Number(team.heat || 0);
        let best = { side: ctx.defaultSide || 1, score: -Infinity };
        for (const side of [-1, 1]) {
            const probeSteps = [
                { joyX: side * 0.74, joyY: altitude < 28 ? 0.36 : 0.12, roll: this.clamp(side * Math.PI / 5.5, -Math.PI / 5.5, Math.PI / 5.5) },
                { joyX: side * 0.58, joyY: altitude < 28 ? 0.28 : 0.1, roll: this.clamp(side * Math.PI / 8, -Math.PI / 8, Math.PI / 8) },
                { joyX: side * 0.46, joyY: altitude < 30 ? 0.22 : 0.08, roll: this.clamp(side * Math.PI / 10, -Math.PI / 10, Math.PI / 10) }
            ];
            const action = {
                ...base,
                state: 'urbanAvoidSideProbe',
                throttle: heat > 78 ? 3 : 4,
                ...probeSteps[0],
                reason: 'Probe urban avoid side'
            };
            const continuations = probeSteps.slice(1).map((step, index) => ({
                ...base,
                state: `urbanAvoidSideProbeContinue${index + 1}`,
                throttle: heat > 78 ? 3 : 4,
                ...step,
                reason: 'Probe urban avoid side continuation'
            }));
            const safety = this.evaluateActionSafety(teamId, action, continuations);
            const score =
                safety.score +
                (Number(safety.nearestBuilding || 0) * 7) +
                (Number(safety.finalAP || 0) * 0.16) -
                (safety.buildingHit ? 500 : 0);
            if (score > best.score) best = { side, score };
        }
        return best.side || ctx.defaultSide || 1;
    },

    planUrbanRoute(teamId, ctx) {
        const team = (typeof GameContext !== 'undefined' && GameContext.getTeam) ? GameContext.getTeam(teamId) : null;
        if (!team || !ctx || !ctx.urbanArenaMode) return null;
        const base = { weapon: 'gun', queueAction: 'none', ready: true };
        const altitude = Number(ctx.altitude || 0);
        const energyLow = !!ctx.energyLow;
        const breakSide = ctx.breakSide || 1;
        const preferredSide = Math.sign(ctx.preferredSide || breakSide || 1) || 1;
        const maskInfo = ctx.maskInfo || {};
        const coverInfo = ctx.coverInfo || {};
        const turnNo = Number(ctx.turnNo || 1);
        const obstacles = this.getObstacles();
        const denseUrban = !!ctx.denseUrban || this.isDenseUrbanContext(ctx.arenaMode, obstacles);
        const brakeTurnMemory = this.getBrakeTurnMemory(teamId);
        const recentlyBrakeTurned = (turnNo - Number(brakeTurnMemory.lastTurn || -99)) <= 3;
        const pressure =
            coverInfo.collisionRisk === 'medium' ||
            coverInfo.collisionRisk === 'high' ||
            ctx.missileThreatLikely ||
            ctx.actualMissileThreat ||
            ctx.mandatoryMergeBreak ||
            coverInfo.forwardDistance < 56 ||
            coverInfo.distance < 42;
        if (!pressure) return null;

        const tuning = this.getTuning();
        const climbY = altitude < 20 ? 0.48 : (energyLow ? 0.22 : (altitude >= tuning.combatBandMin + 4 ? 0.04 : 0.14));
        const throttle = team.heat > 78 ? 3 : (energyLow ? 5 : 4);
        const candidates = [];
        const sideOrder = [preferredSide, -preferredSide];
        for (const side of sideOrder) {
            candidates.push(
                { ...base, state: 'urbanRouteSide', statusText: 'NPC: 城市規劃-側向繞行', throttle, joyX: this.clamp(side * 0.62, -0.82, 0.82), joyY: climbY, roll: this.clamp(side * Math.PI / 7, -Math.PI / 7, Math.PI / 7), reason: 'Urban planner side route' },
                { ...base, state: 'urbanPreemptiveRoute', statusText: 'NPC: 城市規劃-提前繞行', throttle, joyX: this.clamp(side * 0.58, -0.72, 0.72), joyY: altitude < 28 ? 0.34 : (altitude >= tuning.combatBandMin + 4 ? 0.02 : 0.1), roll: this.clamp(side * Math.PI / 8, -Math.PI / 8, Math.PI / 8), reason: 'Urban planner preemptive route' },
                { ...base, state: 'urbanRouteBreakSide', statusText: 'NPC: 城市規劃-標準脫離', throttle, joyX: this.clamp(side * 0.58, -0.7, 0.7), joyY: climbY, roll: this.clamp(side * Math.PI / 7, -Math.PI / 7, Math.PI / 7), reason: 'Urban planner break-side route' }
            );
            if (this.shouldAllowUrbanClimb(altitude, coverInfo, denseUrban, tuning)) {
                candidates.push({
                    ...base,
                    state: 'urbanClimbingTurn',
                    statusText: 'NPC: 城市規劃-爬升轉向',
                    throttle: team.heat > 78 ? 4 : 5,
                    joyX: this.clamp(side * (denseUrban ? 0.34 : 0.46), -0.58, 0.58),
                    joyY: altitude < 30 ? 0.68 : (denseUrban ? 0.56 : 0.42),
                    roll: this.clamp(side * Math.PI / 10, -Math.PI / 10, Math.PI / 10),
                    reason: 'Urban planner climbing turn'
                });
            }
            if (coverInfo.collisionRisk === 'high') {
                candidates.push({
                    ...base,
                    state: energyLow ? 'obstacleEnergyClimbRoute' : 'obstacleEmergencyRoute',
                    statusText: energyLow ? 'NPC: 城市規劃-低能爬升' : 'NPC: 城市規劃-緊急脫離',
                    throttle: team.heat > 78 ? 4 : 5,
                    joyX: this.clamp(side * (energyLow ? 0.42 : 0.94), -1, 1),
                    joyY: altitude < 30 ? 0.7 : (energyLow ? 0.34 : 0.52),
                    roll: this.clamp(side * Math.PI / 6.5, -Math.PI / 6.5, Math.PI / 6.5),
                    reason: 'Urban planner emergency route'
                });
            }
        }

        candidates.push({
            ...base,
            state: 'urbanRouteClimbOut',
            statusText: 'NPC: 城市規劃-爬升脫離',
            throttle: team.heat > 78 ? 3 : 5,
            joyX: this.clamp(breakSide * 0.22, -0.3, 0.3),
            joyY: altitude < 26 ? 0.55 : 0.35,
            roll: this.clamp(breakSide * Math.PI / 12, -Math.PI / 12, Math.PI / 12),
            reason: 'Urban planner climb-out route'
        });
        if (altitude >= tuning.combatBandMin + 6) {
            candidates.pop();
        }

        const brakeTurnAllowed =
            !denseUrban &&
            obstacles.length < 6 &&
            !recentlyBrakeTurned &&
            !energyLow &&
            !ctx.actualMissileThreat &&
            !ctx.lowAltitudeTacticalBan &&
            coverInfo.collisionRisk === 'low' &&
            (team.ap || 0) >= 88 &&
            altitude >= 24 &&
            Number(coverInfo.distance || Infinity) >= 18;
        if (brakeTurnAllowed) {
            const brakeThrottle = team.heat > 74 ? 2 : 3;
            const brakeJoyY = altitude < 32 ? 0.18 : 0.02;
            const brakeRoll = Math.PI / 4.8;
            candidates.push(
                { ...base, state: 'urbanBrakeTurnLeft', statusText: 'NPC: 城市規劃-減速左急轉', throttle: brakeThrottle, joyX: -0.92, joyY: brakeJoyY, roll: -brakeRoll, brakeTurn: true, reason: 'Urban brake turn left; one-turn speed trade for turn radius' },
                { ...base, state: 'urbanBrakeTurnRight', statusText: 'NPC: 城市規劃-減速右急轉', throttle: brakeThrottle, joyX: 0.92, joyY: brakeJoyY, roll: brakeRoll, brakeTurn: true, reason: 'Urban brake turn right; one-turn speed trade for turn radius' },
                { ...base, state: 'urbanBrakeTurnBreakSide', statusText: 'NPC: 城市規劃-減速脫離轉向', throttle: brakeThrottle, joyX: this.clamp(breakSide * 0.88, -0.95, 0.95), joyY: brakeJoyY, roll: this.clamp(breakSide * brakeRoll, -brakeRoll, brakeRoll), brakeTurn: true, reason: 'Urban brake turn toward merge-break side' }
            );
        }

        if (maskInfo.available && maskInfo.direction && !maskInfo.pathBlocked && maskInfo.score >= 70) {
            candidates.push({
                ...base,
                state: 'urbanRouteMask',
                statusText: 'NPC: 城市規劃-遮蔽航線',
                throttle: maskInfo.distance > 45 ? 4 : 3,
                joyX: this.clamp(maskInfo.direction.x * 0.82, -0.72, 0.72),
                joyY: this.clamp(maskInfo.direction.y * 0.32 + (altitude < 24 ? 0.18 : 0), -0.18, 0.42),
                roll: this.clamp(maskInfo.direction.x * Math.PI / 5, -Math.PI / 5, Math.PI / 5),
                reason: 'Urban planner high-score mask route'
            });
        }

        let best = null;
        for (const candidate of candidates) {
            this.adjustActionForCombatBand(candidate, altitude, coverInfo, tuning);
            const continuation1 = this.buildUrbanRouteContinuation(base, candidate, team, altitude, 1);
            const continuation2 = this.buildUrbanRouteContinuation(base, candidate, team, altitude, 2);
            this.adjustActionForCombatBand(continuation1, altitude, coverInfo, tuning);
            this.adjustActionForCombatBand(continuation2, altitude, coverInfo, tuning);
            const eval2 = this.evaluateActionSafety(teamId, candidate, [continuation1, continuation2]);
            let routeScore = eval2.score;
            if (!eval2.buildingHit) routeScore += 80;
            if (eval2.nearestBuilding >= 12) routeScore += eval2.nearestBuilding * 4;
            else if (eval2.nearestBuilding >= 8) routeScore += 16;
            if (eval2.finalAP >= 80) routeScore += 22;
            else if (eval2.finalAP < 60) routeScore -= 35;
            if (candidate.state === 'urbanRouteMask') routeScore += Math.min(45, (maskInfo.score || 0) * 0.18);
            if (candidate.state === 'urbanClimbingTurn') routeScore += denseUrban ? 28 : 12;
            if (altitude > tuning.combatBandMax && (candidate.joyY || 0) > 0.1) routeScore -= 45;
            if (candidate.brakeTurn) {
                routeScore += 18;
                if (coverInfo.collisionRisk !== 'low') routeScore -= 60;
                if (eval2.finalAP < 72) routeScore -= 45;
                if (eval2.nearestBuilding < 10) routeScore -= 40;
            }
            if ((candidate.state === 'urbanRouteSide' || candidate.state === 'urbanPreemptiveRoute') && coverInfo.collisionRisk === 'medium') {
                routeScore += 30;
            }
            if (candidate.state === 'obstacleEmergencyRoute' && coverInfo.collisionRisk === 'medium') routeScore -= 80;
            if (ctx.mandatoryMergeBreak && Math.sign(candidate.joyX || 0) === Math.sign(breakSide)) routeScore += 12;
            if (Math.sign(candidate.joyX || 0) === preferredSide) routeScore += 8;
            if (!best || routeScore > best.routeScore) {
                best = { action: candidate, eval: eval2, routeScore: Number(routeScore.toFixed(1)) };
            }
        }

        if (!best || best.eval.buildingHit || best.eval.score < -35) return null;
        if (best.action.brakeTurn) this.markBrakeTurn(teamId, turnNo);
        const mappedState =
            best.action.brakeTurn ? 'urbanBrakeTurn'
                : (best.action.state === 'obstacleEnergyClimbRoute' ? 'obstacleEnergyClimb'
                    : (best.action.state === 'obstacleEmergencyRoute' ? 'obstacleEmergencyEscape'
                        : (best.action.state === 'urbanPreemptiveRoute' ? 'urbanPreemptiveAvoid'
                            : (best.action.state === 'urbanClimbingTurn' ? 'urbanClimbingTurn' : 'urbanRouteEscape'))));
        return {
            ...best.action,
            state: mappedState,
            statusText: best.action.statusText,
            urbanRoute: {
                source: best.action.state,
                brakeTurn: best.action.brakeTurn ? 1 : 0,
                score: best.routeScore,
                safetyScore: best.eval.score,
                minAlt: best.eval.minAltitude,
                finalAP: best.eval.finalAP,
                nearestBuilding: best.eval.nearestBuilding
            }
        };
    },

    findNearestCoverDirection(selfPos) {
        const obstacles = this.getObstacles();
        if (!obstacles || obstacles.length === 0) return null;
        let nearest = null;
        let bestDistSq = Infinity;
        const sample = new THREE.Vector3();
        for (let i = 0; i < obstacles.length; i++) {
            const obj = obstacles[i];
            if (!obj || typeof obj.getWorldPosition !== 'function') continue;
            obj.getWorldPosition(sample);
            const distSq = sample.distanceToSquared(selfPos);
            if (distSq < bestDistSq) {
                bestDistSq = distSq;
                nearest = sample.clone();
            }
        }
        if (!nearest) return null;
        return nearest.sub(selfPos).normalize();
    },

    getCoverInfo(selfPos, selfForward, ap = 120) {
        const obstacles = this.getObstacles();
        const info = {
            available: false,
            direction: null,
            distance: Infinity,
            forwardDistance: Infinity,
            collisionRisk: 'low',
            mode: 'clear'
        };
        if (!obstacles || obstacles.length === 0) return info;

        const box = new THREE.Box3();
        const nearestPoint = new THREE.Vector3();
        const clampedPoint = new THREE.Vector3();
        const flatForward = selfForward.clone();
        flatForward.y = 0;
        if (flatForward.lengthSq() < 0.0001) flatForward.set(0, 0, 1);
        flatForward.normalize();

        let bestThreat = { riskPriority: 3, distance: Infinity, forwardDist: Infinity, collisionRisk: 'low', nearestPoint: null };

        for (let i = 0; i < obstacles.length; i++) {
            const obj = obstacles[i];
            if (!obj) continue;
            box.setFromObject(obj);
            box.clampPoint(selfPos, clampedPoint);
            const dist = clampedPoint.distanceTo(selfPos);
            const toBuilding = clampedPoint.clone().sub(selfPos);
            const flatTo = toBuilding.clone();
            flatTo.y = 0;
            const flatDist = flatTo.length();
            const forwardDist = flatDist > 0.001 ? flatTo.normalize().dot(flatForward) * flatDist : 0;
            const lateral = flatForward.x * toBuilding.z - flatForward.z * toBuilding.x;
            const behind = forwardDist < -4;
            const collisionRisk = behind && dist >= 8
                ? 'low'
                : (dist < 12 || (forwardDist > 0 && forwardDist < 24 && Math.abs(lateral) < 18)
                    ? 'high'
                    : (dist < 26 || (forwardDist > 0 && forwardDist < 46 && Math.abs(lateral) < 24) ? 'medium' : 'low'));
            const riskPriority = collisionRisk === 'high' ? 0 : (collisionRisk === 'medium' ? 1 : 2);
            if (riskPriority < bestThreat.riskPriority || (riskPriority === bestThreat.riskPriority && dist < bestThreat.distance)) {
                bestThreat = {
                    riskPriority,
                    distance: dist,
                    forwardDist: forwardDist,
                    collisionRisk,
                    nearestPoint: clampedPoint.clone()
                };
            }
        }

        if (bestThreat.nearestPoint) {
            info.available = true;
            info.distance = bestThreat.distance;
            info.forwardDistance = bestThreat.forwardDist;
            info.collisionRisk = bestThreat.collisionRisk;
            nearestPoint.copy(bestThreat.nearestPoint);
            const awayFromBuilding = nearestPoint.clone().sub(selfPos);
            if (awayFromBuilding.lengthSq() < 0.0001) {
                info.direction = new THREE.Vector3(0, 1, 0);
            } else {
                info.direction = awayFromBuilding.normalize();
            }
            if (info.collisionRisk === 'high') {
                info.mode = 'collisionAvoid';
            } else if (info.collisionRisk === 'medium') {
                info.mode = 'coverMaskTurn';
            } else if (info.distance > 32) {
                info.mode = 'coverIngress';
            } else {
                info.mode = 'coverMaskTurn';
            }
        }

        const forwardCheckDistance = this.clamp(24 + (ap * 0.28), 32, 72);
        this.raycaster.set(selfPos, selfForward.clone().normalize());
        this.raycaster.near = 0.1;
        this.raycaster.far = forwardCheckDistance;
        const hits = this.raycaster.intersectObjects(obstacles, true);
        if (hits.length > 0) {
            info.forwardDistance = Math.min(info.forwardDistance, hits[0].distance);
            if (hits[0].distance < 24) info.collisionRisk = 'high';
            else if (hits[0].distance < 46 && info.collisionRisk !== 'high') info.collisionRisk = 'medium';
            if (info.collisionRisk === 'high') info.mode = 'collisionAvoid';
        }

        return info;
    },

    clampPointOutsideBox(point, box, margin = 7) {
        const center = box.getCenter(new THREE.Vector3());
        const size = box.getSize(new THREE.Vector3());
        const halfX = Math.max(size.x / 2, 1);
        const halfZ = Math.max(size.z / 2, 1);
        const out = point.clone();
        const localX = out.x - center.x;
        const localZ = out.z - center.z;
        if (Math.abs(localX) < halfX + margin && Math.abs(localZ) < halfZ + margin) {
            if (Math.abs(localX / halfX) > Math.abs(localZ / halfZ)) {
                out.x = center.x + Math.sign(localX || 1) * (halfX + margin);
            } else {
                out.z = center.z + Math.sign(localZ || 1) * (halfZ + margin);
            }
        }
        return out;
    },

    findBestMaskPoint(selfPos, enemyPos, selfForward, ap = 120) {
        const obstacles = this.getObstacles();
        const result = {
            available: false,
            point: null,
            direction: null,
            score: -999,
            masked: false,
            pathBlocked: false,
            distance: Infinity,
            clearance: 0,
            turnCostDeg: 180,
            state: 'none'
        };
        if (!obstacles || obstacles.length === 0) return result;

        const box = new THREE.Box3();
        const center = new THREE.Vector3();
        const size = new THREE.Vector3();
        const enemyFlat = new THREE.Vector3();
        const candidate = new THREE.Vector3();
        const clamped = new THREE.Vector3();
        const maxConsiderDistance = 135;

        for (let i = 0; i < obstacles.length; i++) {
            const obj = obstacles[i];
            if (!obj) continue;
            box.setFromObject(obj);
            box.getCenter(center);
            box.getSize(size);

            const radius = Math.max(size.x, size.z) / 2 + 18;
            enemyFlat.subVectors(center, enemyPos);
            enemyFlat.y = 0;
            if (enemyFlat.lengthSq() < 0.001) enemyFlat.set(0, 0, 1);
            enemyFlat.normalize();
            const side = new THREE.Vector3(-enemyFlat.z, 0, enemyFlat.x);
            const y = Math.max(24, Math.min(Math.max(selfPos.y, 24), box.max.y + 8));
            const rawCandidates = [
                center.clone().add(enemyFlat.clone().multiplyScalar(radius)),
                center.clone().add(side.clone().multiplyScalar(radius)),
                center.clone().add(side.clone().multiplyScalar(-radius)),
                center.clone().add(enemyFlat.clone().multiplyScalar(radius * 0.75)).add(side.clone().multiplyScalar(radius * 0.75)),
                center.clone().add(enemyFlat.clone().multiplyScalar(radius * 0.75)).add(side.clone().multiplyScalar(-radius * 0.75))
            ];

            for (let c = 0; c < rawCandidates.length; c++) {
                candidate.copy(rawCandidates[c]);
                candidate.y = y;
                candidate.copy(this.clampPointOutsideBox(candidate, box, 14));
                box.clampPoint(candidate, clamped);
                const clearance = clamped.distanceTo(candidate);
                const dist = candidate.distanceTo(selfPos);
                if (dist > maxConsiderDistance || clearance < 12) continue;

                const toCandidate = candidate.clone().sub(selfPos);
                const dir = toCandidate.clone().normalize();
                const turnCost = selfForward.angleTo(dir) * 180 / Math.PI;
                const masked = this.hasObstacleBetween(enemyPos, candidate);
                const pathBlocked = this.hasObstacleBetween(selfPos, candidate);
                const reachable = turnCost < (ap > 140 ? 95 : 125);
                let score = 0;
                if (masked) score += 100;
                if (!pathBlocked) score += 35;
                if (reachable) score += 25;
                score += this.clamp((maxConsiderDistance - dist) / maxConsiderDistance, 0, 1) * 20;
                score += this.clamp((clearance - 5) / 20, 0, 1) * 15;
                score -= Math.max(0, turnCost - 45) * 0.35;
                if (pathBlocked) score -= 45;
                if (turnCost > 135) score -= 55;

                if (score > result.score) {
                    result.available = true;
                    result.point = candidate.clone();
                    result.direction = dir;
                    result.score = Number(score.toFixed(1));
                    result.masked = masked;
                    result.pathBlocked = pathBlocked;
                    result.distance = Number(dist.toFixed(1));
                    result.clearance = Number(clearance.toFixed(1));
                    result.turnCostDeg = Number(turnCost.toFixed(1));
                    result.state = dist > 45 ? 'maskIngress' : (masked ? 'maskedHold' : 'maskTurn');
                }
            }
        }

        return result;
    },

    updateEnemyTrack(teamId, enemyPos, canUpdate = true) {
        const key = this.getTrackKey(teamId);
        const prev = this.trackMemory[key];
        if (canUpdate && enemyPos) {
            const velocity = prev && prev.pos ? enemyPos.clone().sub(prev.pos) : new THREE.Vector3(0, 0, 0);
            this.trackMemory[key] = { pos: enemyPos.clone(), velocity };
            return this.trackMemory[key];
        }
        return prev || { pos: enemyPos ? enemyPos.clone() : null, velocity: new THREE.Vector3(0, 0, 0) };
    },

    predictEnemyPosition(teamId, enemyPos, leadTurns, canUpdateTrack = true) {
        const track = this.updateEnemyTrack(teamId, enemyPos, canUpdateTrack);
        const basePos = (canUpdateTrack && enemyPos)
            ? enemyPos
            : (track && track.pos ? track.pos : enemyPos);
        if (!basePos) return new THREE.Vector3();
        return basePos.clone().add((track.velocity || new THREE.Vector3(0, 0, 0)).clone().multiplyScalar(leadTurns));
    },

    planLookaheadIntercept(teamId, selfForward, localToEnemy, enemyPos, sensorSeenNow, liveSelf, tuning) {
        const fallback = {
            horizontalBias: this.clamp(-localToEnemy.x * 1.25, -1, 1),
            verticalBias: this.clamp(localToEnemy.y * 0.85, -0.65, 0.65),
            leadTurns: 0.8,
            profile: 'direct',
            score: null
        };
        if (!liveSelf || !liveSelf.wrapper || typeof simulateFlight !== 'function') return fallback;

        const leadCandidates = [0.6, 1.0, 1.4];
        const actionProfiles = [
            { id: 'direct', x: 1.0, y: 1.0, throttle: 4 },
            { id: 'cut', x: 1.25, y: 0.9, throttle: 4 },
            { id: 'lag', x: 0.72, y: 0.65, throttle: 3 }
        ];

        let best = { ...fallback, score: -9999 };
        for (let i = 0; i < leadCandidates.length; i++) {
            const lead = leadCandidates[i];
            const enemyFuture1 = this.predictEnemyPosition(teamId, enemyPos, lead, false);
            const enemyFuture2 = this.predictEnemyPosition(teamId, enemyPos, lead + 0.8, false);
            const toFuture1 = enemyFuture1.clone().sub(liveSelf.wrapper.position);
            if (toFuture1.lengthSq() < 0.0001) continue;
            const toFuture1Norm = toFuture1.clone().normalize();
            const localFuture1 = toFuture1Norm.clone().applyQuaternion(liveSelf.wrapper.quaternion.clone().invert()).normalize();
            const baseX = this.clamp(-localFuture1.x * 1.2, -1, 1);
            const baseY = this.clamp(localFuture1.y * 0.85, -0.65, 0.65);

            for (let j = 0; j < actionProfiles.length; j++) {
                const profile = actionProfiles[j];
                const action = {
                    joyX: this.clamp(baseX * profile.x, -1, 1),
                    joyY: this.clamp(baseY * profile.y, -0.75, 0.75),
                    throttle: profile.throttle,
                    queueAction: 'none'
                };
                const command = this.actionToCommand(liveSelf, action);
                const sim = simulateFlight(liveSelf, [command, command]);
                const points = sim.points || [];
                const quats = sim.quats || [];
                if (!points.length || !quats.length) continue;
                const finalPos = points[points.length - 1];
                const finalQuat = quats[quats.length - 1];
                const finalForward = new THREE.Vector3(0, 0, 1).applyQuaternion(finalQuat).normalize();
                const toEnemy2 = enemyFuture2.clone().sub(finalPos);
                if (toEnemy2.lengthSq() < 0.0001) continue;
                const toEnemy2Norm = toEnemy2.clone().normalize();
                const finalAngleDeg = finalForward.angleTo(toEnemy2Norm) * 180 / Math.PI;
                const finalDistance = toEnemy2.length();
                const localFinal = toEnemy2Norm.clone().applyQuaternion(finalQuat.clone().invert()).normalize();

                let score = 0;
                score += this.clamp((95 - finalAngleDeg) / 95, -1, 1) * 75;
                score += this.clamp((52 - Math.abs(localFinal.x * 100)) / 52, -1, 1) * 28;
                score += this.clamp((42 - Math.abs(localFinal.y * 100)) / 42, -1, 1) * 16;
                score += this.clamp((130 - finalDistance) / 130, -1, 1) * 20;
                score -= Math.max(0, finalDistance - 90) * 0.08;
                score -= Math.max(0, Math.abs(action.joyX) - 0.8) * 25;
                score -= Math.max(0, Math.abs(action.joyY) - 0.55) * 18;
                if (profile.id === 'cut' && finalDistance < 26) score -= 12;
                score += (tuning && typeof tuning.interceptTurnGain === 'number') ? tuning.interceptTurnGain * 6 : 0;

                if (score > best.score) {
                    best = {
                        horizontalBias: action.joyX,
                        verticalBias: action.joyY,
                        leadTurns: lead,
                        profile: profile.id,
                        score: Number(score.toFixed(2)),
                        finalAngleDeg: Number(finalAngleDeg.toFixed(1)),
                        finalDistance: Number(finalDistance.toFixed(1))
                    };
                }
            }
        }

        return Number.isFinite(best.score) ? best : fallback;
    },

    withDebug(action, debugBase, tree, mode) {
        return {
            ...action,
            debug: { ...debugBase, tree, mode }
        };
    },

    decide(teamId, battleState = GameContext.getSerializableBattleState()) {
        const self = battleState.teams[teamId];
        const enemyId = this.getEnemyId(teamId);
        const enemy = battleState.teams[enemyId];
        const liveSelf = (typeof GameContext !== 'undefined' && GameContext.getTeam) ? GameContext.getTeam(teamId) : null;

        if (!self || !enemy || self.isDestroyed || enemy.isDestroyed || !self.position || !enemy.position) {
            return {
                state: 'idle',
                statusText: 'NPC: 無有效目標',
                throttle: 3,
                joyX: 0,
                joyY: 0,
                roll: 0,
                weapon: 'gun',
                queueAction: 'none',
                ready: true,
                reason: 'No valid target'
            };
        }

        const selfPos = this.toVector3(self.position);
        const enemyPos = this.toVector3(enemy.position);
        const selfForward = this.toVector3(self.forward).normalize();
        const enemyForward = this.toVector3(enemy.forward).normalize();
        const turnNo = Number(battleState.currentTurn || ((typeof GameContext !== 'undefined' && GameContext.state) ? GameContext.state.currentTurn : 1) || 1);
        const sensor = this.evaluateSensorContact(teamId, selfPos, selfForward, enemyPos, enemyForward, turnNo);
        const trackedEnemyPos = sensor.seenNow
            ? enemyPos
            : (sensor.memoryPos || null);
        if (!trackedEnemyPos) {
            const acConfig = (typeof CONFIG !== 'undefined' && CONFIG.aircrafts) ? CONFIG.aircrafts[self.type || 'mig21'] : null;
            const maxPitchCmd = acConfig ? acConfig.maxPitch : Math.PI / 3;
            const searchGroundRisk = selfPos.y < 24 || (selfPos.y < 55 && selfForward.y < -0.12);
            if (searchGroundRisk) {
                const lowAlt = selfPos.y < 18;
                return this.withDebug({
                    state: lowAlt ? 'emergencyPullUp' : 'groundAvoid',
                    statusText: `NPC: 搜索中地面避撞 ${selfPos.y.toFixed(1)}m`,
                    throttle: self.heat > 82 ? 4 : 5,
                    joyX: 0,
                    joyY: lowAlt ? 0.95 : 0.68,
                    pitchCmd: -maxPitchCmd * (lowAlt ? 0.9 : 0.62),
                    roll: 0,
                    weapon: 'gun',
                    queueAction: 'none',
                    ready: true,
                    reason: 'No-contact search is overridden by ground safety'
                }, {
                    contact: 0,
                    seenNow: 0,
                    memoryTurnsLeft: 0,
                    sensorDistance: sensor.distance,
                    sensorAngleDeg: sensor.angleDeg,
                    sensorLOS: sensor.losBlocked ? 1 : 0,
                    altitude: Number(selfPos.y.toFixed(1)),
                    forwardY: Number(selfForward.y.toFixed(2))
                }, [
                    `sensorGate: contact=0 seen=0 mem=0 dist=${sensor.distance} ang=${sensor.angleDeg}`,
                    `searchGroundGate: alt=${selfPos.y.toFixed(1)} fwdY=${selfForward.y.toFixed(2)} risk=true`,
                    `selected: ${lowAlt ? 'emergencyPullUp' : 'groundAvoid'}`
                ], lowAlt ? 'emergencyPullUp' : 'groundAvoid');
            }
            const searchYaw = ((turnNo + (teamId === 'red' ? 0 : 1)) % 2 === 0) ? 0.42 : -0.42;
            return this.withDebug({
                state: 'search',
                statusText: 'NPC: 搜索目標',
                throttle: self.heat > 78 ? 3 : 4,
                joyX: searchYaw,
                joyY: selfPos.y < 24 ? 0.25 : 0.05,
                roll: this.clamp(searchYaw * Math.PI / 6, -Math.PI / 6, Math.PI / 6),
                weapon: 'gun',
                queueAction: 'none',
                ready: true,
                reason: 'No contact and no memory'
            }, {
                contact: 0,
                seenNow: 0,
                memoryTurnsLeft: 0,
                sensorDistance: sensor.distance,
                sensorAngleDeg: sensor.angleDeg,
                sensorLOS: sensor.losBlocked ? 1 : 0
            }, [`sensorGate: contact=0 seen=0 mem=0 dist=${sensor.distance} ang=${sensor.angleDeg}`], 'search');
        }
        const tuning = this.getTuning();
        const acConfig = (typeof CONFIG !== 'undefined' && CONFIG.aircrafts) ? CONFIG.aircrafts[self.type || 'mig21'] : null;
        const maxPitchCmd = acConfig ? acConfig.maxPitch : Math.PI / 3;
        const coverInfo = this.getCoverInfo(selfPos, selfForward, self.ap || self.speed || 120);
        const arenaMode = (typeof GameContext !== 'undefined' && GameContext.getArenaMode) ? GameContext.getArenaMode() : 'buildings';
        const obstacleStressMode = arenaMode === 'obstacle-stress';

        const trackedEnemyForward = sensor.seenNow
            ? enemyForward
            : (sensor.memoryForward || enemyForward);
        const enemyLeadPos = this.predictEnemyPosition(teamId, trackedEnemyPos, 0.8, sensor.seenNow);
        const toEnemy = enemyLeadPos.clone().sub(selfPos);
        const distance = toEnemy.length();
        const toEnemyNorm = toEnemy.clone().normalize();
        const localToEnemy = toEnemyNorm.clone();
        if (liveSelf && liveSelf.wrapper) {
            localToEnemy.applyQuaternion(liveSelf.wrapper.quaternion.clone().invert()).normalize();
        }
        const angleToTarget = selfForward.angleTo(toEnemyNorm);
        const angleToTargetDeg = angleToTarget * 180 / Math.PI;
        const loopEval = this.evaluateLoopTrap(teamId, distance, angleToTargetDeg, localToEnemy.x, turnNo);
        const lowAltRecoverLock = this.updateLowAltRecoveryLock(teamId, selfPos.y, turnNo);
        const postGroundRecoveryLock = this.updatePostGroundRecoveryLock(teamId, selfPos.y, selfForward.y, turnNo);
        const altitude = selfPos.y;
        const targetAbove = enemyLeadPos.y - selfPos.y;

        const selfSpeedStep = (self.speed || self.ap || 100) * 0.015 / 100;
        const enemySpeedStep = (enemy.speed || enemy.ap || 100) * 0.015 / 100;
        const selfVel = selfForward.clone().multiplyScalar(selfSpeedStep);
        const enemyVel = trackedEnemyForward.clone().multiplyScalar(enemySpeedStep);
        const relativeVel = selfVel.clone().sub(enemyVel);
        const closureSpeed = relativeVel.dot(toEnemyNorm);
        const predictedSeparation = distance - (closureSpeed * 40);
        const headOnFactor = trackedEnemyForward.dot(selfPos.clone().sub(enemyLeadPos).normalize());
        const overrideMode = self.aiManualOverride || 'auto';
        const policyMode = this.normalizePolicyMode(self.aiPolicyMode || this.getPolicyMode(teamId));
        const enemyToSelf = selfPos.clone().sub(enemyLeadPos).normalize();
        const enemyAspectToSelf = trackedEnemyForward.angleTo(enemyToSelf);
        const enemyMissileArmed = (enemy.pylons || []).some(p => p.state === 'armed');
        const enemyMissileStandby = (enemy.pylons || []).some(p => p.state === 'standby');
        const enemyMissileReady = enemyMissileArmed || enemyMissileStandby;
        const enemyMissileQueued = enemy.queuedAction === 'missile';
        const enemyMissileInFlight = (enemy.activeMissiles || []).some(m => m.active && !m.exploded);
        const missileLockRange = (typeof CONFIG !== 'undefined' && CONFIG.weapons && CONFIG.weapons.fox2 && CONFIG.weapons.fox2.seekerRange) ? CONFIG.weapons.fox2.seekerRange : 60;
        const missileLockAngle = (typeof CONFIG !== 'undefined' && CONFIG.weapons && CONFIG.weapons.fox2 && CONFIG.weapons.fox2.seekerAngle) ? CONFIG.weapons.fox2.seekerAngle : Math.PI / 12;
        const flareTriggerDistance = missileLockRange + (policyMode === 'heuristic' ? 14 : 8);
        const enemyCanLaunchSoon = sensor.seenNow && enemy.weapon === 'missile' && enemyMissileReady && enemyAspectToSelf < Math.PI / 3 && distance < flareTriggerDistance;
        const predictedShotWindow = sensor.seenNow && enemy.weapon === 'missile' && enemyMissileReady && distance < (flareTriggerDistance + 10) && headOnFactor > 0.45 && predictedSeparation < 30;
        const lineOfSightBlocked = this.hasObstacleBetween(enemyPos, selfPos);
        const maskInfo = this.findBestMaskPoint(selfPos, enemyPos, selfForward, self.ap || self.speed || 120);
        const missileMaxRange = (typeof CONFIG !== 'undefined' && CONFIG.weapons && CONFIG.weapons.fox2 && CONFIG.weapons.fox2.maxFlightRange)
            ? CONFIG.weapons.fox2.maxFlightRange
            : 65;
        const flareUseDistance = missileMaxRange + 18;
        const missileThreatScore =
            (enemyMissileInFlight ? 0.74 : 0) +
            (enemyMissileQueued ? 0.58 : 0) +
            (enemyCanLaunchSoon ? 0.34 : 0) +
            (predictedShotWindow ? 0.26 : 0) +
            (distance < flareUseDistance ? 0.24 : 0) +
            (enemyAspectToSelf < Math.PI / 4 ? 0.16 : 0) +
            (headOnFactor > 0.58 ? 0.12 : 0) -
            (lineOfSightBlocked ? 0.25 : 0);
        const threatScore = this.clamp(missileThreatScore, 0, 1);
        const threatLevel = threatScore >= 0.78 ? 'high' : (threatScore >= 0.45 ? 'medium' : 'low');
        const missileThreatLikely = threatScore >= 0.55;
        const canUseFlare = (self.flareAmmo || 0) > 0;
        const lowFlareReserve = (self.flareAmmo || 0) <= 1;
        const actualMissileThreat = enemyMissileInFlight || enemyMissileQueued;
        const urgentMissileThreat = actualMissileThreat || (threatLevel === 'high' && distance < flareTriggerDistance);
        const shouldSaveFlare = lowFlareReserve && !urgentMissileThreat;
        const lastFlareTurn = liveSelf ? Number(liveSelf.aiLastFlareTurn || -99) : -99;
        const flareCooldownReady = (turnNo - lastFlareTurn) >= 2;
        const urbanArenaMode = ['sparse-urban', 'medium-urban', 'dense-urban', 'obstacle-stress'].includes(arenaMode);
        const maskCoverAllowed = coverInfo.collisionRisk === 'low' ||
            (urbanArenaMode && coverInfo.collisionRisk === 'medium' && maskInfo.available && maskInfo.score >= 80 && !maskInfo.pathBlocked);
        const terrainSafeForMask = altitude > 24 && maskCoverAllowed && selfForward.y > -0.25;
        const maskUsable = terrainSafeForMask && maskInfo.available && maskInfo.score >= 55 && !maskInfo.pathBlocked;
        const lowAltitudeTacticalBan = altitude < 10 || lowAltRecoverLock.active;
        const heuristicDefensiveFlare =
            policyMode === 'heuristic' &&
            canUseFlare &&
            !lineOfSightBlocked &&
            !maskUsable &&
            flareCooldownReady &&
            !shouldSaveFlare &&
            (
                actualMissileThreat ||
                (missileThreatLikely && enemyCanLaunchSoon && distance <= (flareTriggerDistance + 6))
            );
        const closeRangeActualThreat = actualMissileThreat && distance <= (flareTriggerDistance + 12);
        const shouldFlareNow = !lowAltitudeTacticalBan &&
            canUseFlare &&
            flareCooldownReady &&
            !lineOfSightBlocked &&
            !shouldSaveFlare &&
            missileThreatLikely &&
            !maskUsable &&
            (
                closeRangeActualThreat ||
                (threatLevel === 'high' && enemyCanLaunchSoon && distance <= flareTriggerDistance)
            ) ||
            heuristicDefensiveFlare;
        const missileLock = distance > 25 && distance <= missileLockRange && angleToTarget <= missileLockAngle && !lineOfSightBlocked && localToEnemy.z > 0.82;
        const baseHorizontalBias = this.clamp(-localToEnemy.x * 1.25, -1, 1);
        const baseVerticalBias = this.clamp(localToEnemy.y * 0.85, -0.65, 0.65);
        const lookaheadAllowed =
            !self.stalled &&
            (self.ap || 0) > (tuning.lowAp + 6) &&
            altitude > 26 &&
            coverInfo.collisionRisk === 'low' &&
            !loopEval.loopTrap;
        const lookaheadPlan = lookaheadAllowed
            ? this.planLookaheadIntercept(
                teamId,
                selfForward,
                localToEnemy,
                enemyLeadPos,
                sensor.seenNow,
                liveSelf,
                tuning
            )
            : {
                horizontalBias: baseHorizontalBias,
                verticalBias: baseVerticalBias,
                leadTurns: 0.8,
                profile: 'disabled',
                score: null,
                finalAngleDeg: null,
                finalDistance: null
            };
        const debugBase = {
            distance: Number(distance.toFixed(1)),
            angleDeg: Number((angleToTarget * 180 / Math.PI).toFixed(1)),
            closure: Number(closureSpeed.toFixed(3)),
            predictedSeparation: Number(predictedSeparation.toFixed(1)),
            headOn: Number(headOnFactor.toFixed(3)),
            override: overrideMode,
            missileThreat: missileThreatLikely ? 1 : 0,
            enemyAspectDeg: Number((enemyAspectToSelf * 180 / Math.PI).toFixed(1)),
            threatScore: Number(threatScore.toFixed(2)),
            threatLevel,
            losBlocked: lineOfSightBlocked ? 1 : 0,
            flareReserve: self.flareAmmo || 0,
            flareCooldown: flareCooldownReady ? 0 : 1,
            actualMissileThreat: actualMissileThreat ? 1 : 0,
            closeRangeActualThreat: closeRangeActualThreat ? 1 : 0,
            flareTriggerDistance,
            policyMode,
            missileLock: missileLock ? 1 : 0,
            missileLockRange,
            missileLockAngleDeg: Number((missileLockAngle * 180 / Math.PI).toFixed(1)),
            targetLocalX: Number(localToEnemy.x.toFixed(2)),
            targetLocalY: Number(localToEnemy.y.toFixed(2)),
            targetLocalZ: Number(localToEnemy.z.toFixed(2)),
            coverDistance: Number((Number.isFinite(coverInfo.distance) ? coverInfo.distance : -1).toFixed(1)),
            coverForwardDistance: Number((Number.isFinite(coverInfo.forwardDistance) ? coverInfo.forwardDistance : -1).toFixed(1)),
            collisionRisk: coverInfo.collisionRisk,
            coverMode: coverInfo.mode,
            maskScore: maskInfo.available ? maskInfo.score : -1,
            maskDistance: Number((Number.isFinite(maskInfo.distance) ? maskInfo.distance : -1).toFixed(1)),
            maskClearance: maskInfo.clearance || 0,
            maskTurnCost: maskInfo.turnCostDeg || 180,
            maskState: maskInfo.state,
            maskPathBlocked: maskInfo.pathBlocked ? 1 : 0,
            maskPoint: maskInfo.point ? {
                x: Number(maskInfo.point.x.toFixed(1)),
                y: Number(maskInfo.point.y.toFixed(1)),
                z: Number(maskInfo.point.z.toFixed(1))
            } : null,
            terrainSafeForMask: terrainSafeForMask ? 1 : 0,
            contact: sensor.hasContact ? 1 : 0,
            seenNow: sensor.seenNow ? 1 : 0,
            memoryContact: sensor.hasMemory && !sensor.seenNow ? 1 : 0,
            memoryTurnsLeft: sensor.memoryTurnsLeft,
            sensorDistance: sensor.distance,
            sensorAngleDeg: sensor.angleDeg,
            sensorLOS: sensor.losBlocked ? 1 : 0,
            sensorRadar: sensor.radarContact ? 1 : 0,
            sensorVisual: sensor.visualContact ? 1 : 0
            ,
            loopCount: loopEval.loopCount,
            loopTrap: loopEval.loopTrap ? 1 : 0,
            lookaheadEnabled: lookaheadAllowed ? 1 : 0,
            lookaheadLead: lookaheadPlan.leadTurns,
            lookaheadProfile: lookaheadPlan.profile,
            lookaheadScore: lookaheadPlan.score,
            lookaheadAngle: lookaheadPlan.finalAngleDeg ?? null,
            lookaheadDistance: lookaheadPlan.finalDistance ?? null,
            lowAltRecoverLock: lowAltRecoverLock.active ? 1 : 0,
            postGroundRecoveryLock: postGroundRecoveryLock.active ? 1 : 0
        };
        const tree = [];
        tree.push(`sensorGate: contact=${sensor.hasContact} seenNow=${sensor.seenNow} mem=${sensor.memoryTurnsLeft} radar=${sensor.radarContact} visual=${sensor.visualContact} los=${sensor.losBlocked}`);
        tree.push(`lookaheadGate: enabled=${lookaheadAllowed} lead=${lookaheadPlan.leadTurns} profile=${lookaheadPlan.profile} score=${lookaheadPlan.score ?? 'n/a'} angle=${lookaheadPlan.finalAngleDeg ?? '-'} dist=${lookaheadPlan.finalDistance ?? '-'}`);
        tree.push(`loopGate: trap=${loopEval.loopTrap} count=${loopEval.loopCount} dist=${distance.toFixed(1)} ang=${angleToTargetDeg.toFixed(1)} lx=${localToEnemy.x.toFixed(2)}`);
        tree.push(`lowAltLock: active=${lowAltRecoverLock.active} until=${lowAltRecoverLock.untilTurn}`);
        tree.push(`postGroundLock: active=${postGroundRecoveryLock.active} until=${postGroundRecoveryLock.untilTurn}`);
        tree.push(`recoverGate: ap=${Math.floor(self.ap)} stalled=${!!self.stalled} alt=${altitude.toFixed(1)}`);
        tree.push(`coverGate: dist=${debugBase.coverDistance} fwd=${debugBase.coverForwardDistance} risk=${coverInfo.collisionRisk} mode=${coverInfo.mode}`);
        tree.push(`maskGate: score=${debugBase.maskScore} dist=${debugBase.maskDistance} turn=${debugBase.maskTurnCost} blocked=${!!debugBase.maskPathBlocked} state=${debugBase.maskState}`);

        const plannedX = (lookaheadPlan && typeof lookaheadPlan.horizontalBias === 'number') ? lookaheadPlan.horizontalBias : baseHorizontalBias;
        const plannedY = (lookaheadPlan && typeof lookaheadPlan.verticalBias === 'number') ? lookaheadPlan.verticalBias : baseVerticalBias;
        const horizontalBias = this.clamp(
            lookaheadAllowed ? (plannedX * 0.75 + baseHorizontalBias * 0.25) : baseHorizontalBias,
            -1,
            1
        );
        const verticalBias = this.clamp(
            lookaheadAllowed ? (plannedY * 0.65 + baseVerticalBias * 0.35) : baseVerticalBias,
            -0.65,
            0.65
        );
        const roll = this.clamp(horizontalBias * 0.42, -Math.PI / 4, Math.PI / 4);
        const breakSide = teamId === 'red' ? 1 : -1;
        const hasArmedMissile = (self.pylons || []).some(p => p.state === 'armed');
        const hasStandbyMissile = (self.pylons || []).some(p => p.state === 'standby');
        const hasAnyMissile = hasArmedMissile || hasStandbyMissile;
        const rangeMode = this.updateWeaponRangeMode(teamId, distance);
        tree.push(`rangeMode: ${rangeMode} dist=${distance.toFixed(1)}`);
        const energyCritical = self.stalled || self.ap < tuning.energyCriticalAp;
        const energyLow = self.ap < tuning.lowAp;
        const steepClimb = selfForward.y > 0.42;
        const stallTrap = self.stalled && selfForward.y > tuning.stallPitchThreshold && altitude > tuning.minRecoverAlt;
        tree.push(`energyGate: critical=${energyCritical} low=${energyLow} steepClimb=${steepClimb} stallTrap=${stallTrap}`);

        const groundRisk = altitude < 24 || (selfForward.y < -0.08 && altitude < 65);
        tree.push(`groundGate: alt=${altitude.toFixed(1)} fwdY=${selfForward.y.toFixed(2)} risk=${groundRisk}`);
        const obstacleDirForAvoidance = coverInfo.direction || new THREE.Vector3(breakSide, 0, 0);
        const geometricAvoidSide = Math.sign(selfForward.clone().cross(obstacleDirForAvoidance).y || breakSide);
        const rawAvoidSide = this.chooseUrbanAvoidSide(teamId, {
            defaultSide: geometricAvoidSide,
            altitude
        });
        const urbanAvoidMemory = this.getUrbanAvoidMemory(teamId);
        const committedAvoidSide = (turnNo <= Number(urbanAvoidMemory.untilTurn || -1) && urbanAvoidMemory.side)
            ? Math.sign(urbanAvoidMemory.side)
            : 0;
        const urbanAvoidSide = committedAvoidSide || rawAvoidSide || breakSide;
        tree.push(`urbanAvoidMemory: side=${urbanAvoidSide} geom=${geometricAvoidSide} committed=${committedAvoidSide ? 1 : 0} until=${urbanAvoidMemory.untilTurn}`);

        const urbanObstacles = this.getObstacles();
        const denseUrban = this.isDenseUrbanContext(arenaMode, urbanObstacles);
        const urbanRouteCtx = {
            urbanArenaMode,
            arenaMode,
            denseUrban,
            coverInfo,
            maskInfo,
            altitude,
            energyLow,
            breakSide,
            preferredSide: urbanAvoidSide,
            policyMode,
            missileThreatLikely,
            actualMissileThreat,
            mandatoryMergeBreak: false,
            lowAltitudeTacticalBan,
            turnNo
        };

        const imminentGroundImpact = altitude < 12 || (altitude < 26 && selfForward.y < -0.45);
        if (!imminentGroundImpact && urbanArenaMode && ((coverInfo.collisionRisk === 'high' && altitude < 28) || (obstacleStressMode && coverInfo.collisionRisk === 'medium' && altitude < 34))) {
            this.updateUrbanAvoidMemory(teamId, urbanAvoidSide, turnNo, 5);
            const routedEmergency = this.pickUrbanRoute(teamId, urbanRouteCtx, debugBase, tree);
            if (routedEmergency) return routedEmergency;
            const tightEscape = coverInfo.distance < 6 || coverInfo.forwardDistance < 10;
            const lowAltitudeEscape = altitude < 22;
            const lowEnergyEscape = self.ap < tuning.lowAp + 4 && !lowAltitudeEscape;
            return this.withDebug({
                state: lowEnergyEscape ? 'obstacleEnergyClimb' : 'obstacleEmergencyEscape',
                statusText: `NPC: 建築緊急脫離 ${debugBase.coverDistance}m`,
                throttle: lowAltitudeEscape ? (self.heat > 72 ? 4 : 5) : (self.heat > 76 ? 3 : 4),
                joyX: this.clamp(urbanAvoidSide * (lowEnergyEscape ? 0.34 : (tightEscape ? 0.58 : 0.44)), -0.68, 0.68),
                joyY: lowAltitudeEscape ? 0.68 : (lowEnergyEscape ? 0.28 : 0.38),
                pitchCmd: -maxPitchCmd * (lowAltitudeEscape ? 0.68 : (lowEnergyEscape ? 0.32 : 0.42)),
                roll: this.clamp(urbanAvoidSide * (lowEnergyEscape ? Math.PI / 12 : Math.PI / 6.5), -Math.PI / 6.5, Math.PI / 6.5),
                weapon: 'gun',
                queueAction: 'none',
                ready: true,
                reason: 'Obstacle escape uses brake-turn unless low altitude requires climb'
            }, debugBase, [...tree, 'selected: obstacleEmergencyEscape'], 'obstacleEmergencyEscape');
        }

        if (altitude < 20 || (altitude < 45 && selfForward.y < -0.2)) {
            return this.withDebug({
                state: 'emergencyPullUp',
                statusText: `NPC: 緊急拉起 ${altitude.toFixed(1)}m`,
                throttle: self.heat > 40 ? 4 : 5,
                joyX: 0,
                joyY: 1,
                pitchCmd: -maxPitchCmd,
                roll: 0,
                weapon: 'gun',
                queueAction: 'none',
                ready: true,
                reason: 'Extreme low altitude overrides all collision logic'
            }, debugBase, [...tree, 'selected: emergencyPullUp'], 'emergencyPullUp');
        }

        if (lowAltRecoverLock.active) {
            const lowAltRecover = altitude < 10;
            return this.withDebug({
                state: 'emergencyRecoverLock',
                statusText: `NPC: 低空保命鎖定 ${altitude.toFixed(1)}m`,
                throttle: self.heat > 40 ? 4 : 5,
                joyX: 0,
                joyY: lowAltRecover ? 0.95 : 0.55,
                pitchCmd: lowAltRecover ? -maxPitchCmd : -(maxPitchCmd * 0.65),
                roll: 0,
                weapon: 'gun',
                queueAction: 'none',
                ready: true,
                reason: 'Two-turn low-altitude recovery lock'
            }, debugBase, [...tree, 'selected: emergencyRecoverLock'], 'emergencyRecoverLock');
        }

        if (postGroundRecoveryLock.active && altitude < tuning.combatBandMin) {
            const bandRemaining = tuning.combatBandMin - altitude;
            return this.withDebug({
                state: 'postGroundClimbOut',
                statusText: `NPC: 低空改出延伸 ${altitude.toFixed(1)}m`,
                throttle: self.heat > 78 ? 4 : 5,
                joyX: 0,
                joyY: bandRemaining > 12 ? 0.58 : (bandRemaining > 6 ? 0.34 : 0.1),
                pitchCmd: -maxPitchCmd * (bandRemaining > 10 ? 0.48 : 0.28),
                roll: 0,
                weapon: 'gun',
                queueAction: 'none',
                ready: true,
                reason: 'Extend climb only until combat band minimum before reacquiring target'
            }, debugBase, [...tree, 'selected: postGroundClimbOut'], 'postGroundClimbOut');
        }

        const altitudeBand = this.getCombatAltitudeProfile(altitude, tuning);
        tree.push(`altitudeBandGate: zone=${altitudeBand.zone} excess=${altitudeBand.excess.toFixed(1)}`);
        if (altitudeBand.needsLevelOut && !groundRisk && coverInfo.collisionRisk !== 'high') {
            return this.withDebug({
                state: 'altitudeBandLevelOut',
                statusText: `NPC: 作戰高度回收 ${altitude.toFixed(1)}m`,
                throttle: self.heat > 78 ? 3 : 4,
                joyX: this.clamp(horizontalBias * 0.22, -0.32, 0.32),
                joyY: altitudeBand.levelOutJoyY,
                pitchCmd: maxPitchCmd * altitudeBand.levelOutPitch,
                roll: 0,
                weapon: 'gun',
                queueAction: 'none',
                ready: true,
                reason: 'Descend back into combat altitude band instead of escaping vertically'
            }, debugBase, [...tree, 'selected: altitudeBandLevelOut'], 'altitudeBandLevelOut');
        }

        if (coverInfo.distance < 3 || (coverInfo.collisionRisk === 'high' && altitude < 22)) {
            const obstacleDir = coverInfo.direction || new THREE.Vector3(breakSide, 0, 0);
            const sideSign = Math.sign(selfForward.clone().cross(obstacleDir).y || breakSide);
            return this.withDebug({
                state: 'terrainEscape',
                statusText: `NPC: 地形脫離 ALT ${altitude.toFixed(1)} CVR ${debugBase.coverDistance}m`,
                throttle: self.heat > 78 ? 3 : 5,
                joyX: this.clamp(sideSign * 0.28, -0.34, 0.34),
                joyY: altitude < 28 ? 0.8 : 0.45,
                pitchCmd: -maxPitchCmd * 0.8,
                roll: this.clamp(sideSign * Math.PI / 12, -Math.PI / 12, Math.PI / 12),
                weapon: 'gun',
                queueAction: 'none',
                ready: true,
                reason: 'Too close to terrain/building for lateral evade'
            }, debugBase, [...tree, 'selected: terrainEscape'], 'terrainEscape');
        }

        if (groundRisk) {
            const recoveryThrottle = self.heat > 82 ? 4 : 5;
            const safePull = altitude < 28 ? 0.82 : (energyLow ? 0.46 : 0.62);
            return this.withDebug({
                state: 'groundAvoid',
                statusText: `NPC: 地面避撞 ${altitude.toFixed(1)}m`,
                throttle: recoveryThrottle,
                joyX: 0,
                joyY: safePull,
                pitchCmd: -maxPitchCmd * (altitude < 28 ? 0.78 : 0.55),
                roll: 0,
                weapon: 'gun',
                queueAction: 'none',
                ready: true,
                reason: 'Ground avoidance overrides stall and energy recovery'
            }, debugBase, [...tree, 'selected: groundAvoid'], 'groundAvoid');
        }

        if (stallTrap && coverInfo.collisionRisk !== 'high') {
            const unloadPitch = altitude > 40 ? 0.4 : 0.18;
            return this.withDebug({
                state: 'stallBreakout',
                statusText: `NPC: 失速改出 AP ${Math.floor(self.ap)} FWDY ${selfForward.y.toFixed(2)}`,
                throttle: self.heat > 78 ? 4 : 5,
                joyX: this.clamp(horizontalBias * 0.2, -0.18, 0.18),
                joyY: altitude > 40 ? -0.45 : -0.16,
                pitchCmd: maxPitchCmd * unloadPitch,
                roll: 0,
                weapon: 'gun',
                queueAction: 'none',
                ready: true,
                reason: 'Break stall by unloading nose and rebuilding airflow'
            }, debugBase, [...tree, 'selected: stallBreakout'], 'stallBreakout');
        }

        if (self.stalled && coverInfo.collisionRisk !== 'high') {
            const lowAltRecover = altitude < 26;
            const recoverPitchCmd = lowAltRecover ? -maxPitchCmd * 0.32 : maxPitchCmd * 0.26;
            return this.withDebug({
                state: 'stallRecoverNoRoll',
                statusText: `NPC: 失速強制改出 AP ${Math.floor(self.ap)} ALT ${altitude.toFixed(1)}`,
                // AB may be blocked by heat logic; MIL(4) is stable for recovery.
                throttle: self.heat > 40 ? 4 : 5,
                joyX: 0,
                joyY: lowAltRecover ? 0.22 : -0.34,
                pitchCmd: recoverPitchCmd,
                roll: 0,
                weapon: 'gun',
                queueAction: 'none',
                ready: true,
                reason: 'Force no-roll stall recovery to regain controllability'
            }, debugBase, [...tree, 'selected: stallRecoverNoRoll'], 'stallRecoverNoRoll');
        }

        if (energyCritical && altitude > 18 && coverInfo.collisionRisk !== 'high') {
            const recoverJoyY = self.stalled
                ? (altitude > 32 ? tuning.recoverPitchBias : 0.15)
                : (altitude < 28 ? 0.22 : tuning.recoverPitchBias * 0.25);
            return this.withDebug({
                state: 'energyRecover',
                statusText: `NPC: 失速/低速恢復 AP ${Math.floor(self.ap)}`,
                throttle: self.heat > 78 ? 3 : 5,
                joyX: 0,
                joyY: recoverJoyY,
                ...(self.stalled && altitude > 30 ? { pitchCmd: maxPitchCmd * 0.14 } : {}),
                roll: 0,
                weapon: 'gun',
                queueAction: 'none',
                ready: true,
                reason: 'Recover energy before maneuvering'
            }, debugBase, [...tree, 'selected: energyRecover'], 'energyRecover');
        }

        const earlyUrbanPressure =
            urbanArenaMode &&
            !lowAltitudeTacticalBan &&
            !energyCritical &&
            !self.stalled &&
            (
                coverInfo.collisionRisk === 'medium' ||
                coverInfo.collisionRisk === 'high' ||
                (!energyLow && (coverInfo.distance < 42 || coverInfo.forwardDistance < 56)) ||
                (maskInfo.available && maskInfo.distance < 58)
            );
        if (earlyUrbanPressure) {
            this.updateUrbanAvoidMemory(teamId, urbanAvoidSide, turnNo, 4);
            const routedEarly = this.pickUrbanRoute(teamId, urbanRouteCtx, debugBase, tree);
            if (routedEarly) return routedEarly;
            const wideTurn = coverInfo.distance > 20;
            const preemptJoyX = this.clamp(urbanAvoidSide * (wideTurn ? 0.74 : 0.62), -0.82, 0.82);
            return this.withDebug({
                state: 'urbanPreemptiveAvoid',
                statusText: `NPC: 城市提前繞行 ${debugBase.coverDistance}m`,
                throttle: self.heat > 78 ? 3 : (wideTurn ? 3 : 4),
                joyX: this.clamp(urbanAvoidSide * (wideTurn ? 0.74 : 0.62), -0.82, 0.82),
                joyY: altitude < 28 ? 0.38 : (wideTurn ? 0.08 : 0.18),
                roll: this.clamp(preemptJoyX * Math.PI / 5.5, -Math.PI / 5.5, Math.PI / 5.5),
                weapon: 'gun',
                queueAction: 'none',
                ready: true,
                reason: 'Preempt medium urban collision risk before emergency distance'
            }, debugBase, [...tree, 'selected: urbanPreemptiveAvoid'], 'urbanPreemptiveAvoid');
        }

        const obstacleLoopRisk = loopEval.loopTrap || energyLow || self.stalled || self.ap < 72;
        if (coverInfo.collisionRisk === 'high' || (obstacleStressMode && coverInfo.collisionRisk === 'medium')) {
            this.updateUrbanAvoidMemory(teamId, urbanAvoidSide, turnNo, 5);
            const routedCollision = this.pickUrbanRoute(teamId, urbanRouteCtx, debugBase, tree);
            if (routedCollision) return routedCollision;
            const lowAltitude = altitude < 18;
            const disengage = obstacleLoopRisk || obstacleStressMode;
            const escapeJoyX = disengage
                ? this.clamp(urbanAvoidSide * (lowAltitude ? 0.22 : 0.42), -0.5, 0.5)
                : this.clamp(urbanAvoidSide * 0.68, -0.75, 0.75);
            const escapeJoyY = lowAltitude ? 0.52 : (disengage ? 0.34 : (energyLow ? 0.24 : 0.18));
            return this.withDebug({
                state: disengage ? 'obstacleDisengage' : 'collisionAvoid',
                statusText: disengage ? `NPC: 建築脫離 AP ${Math.floor(self.ap)}` : `NPC: 建築物避撞 ${debugBase.coverForwardDistance}m`,
                throttle: self.heat > 78 ? 3 : (lowAltitude || energyLow ? 5 : 4),
                joyX: escapeJoyX,
                joyY: escapeJoyY,
                pitchCmd: -maxPitchCmd * (lowAltitude ? 0.55 : 0.34),
                roll: this.clamp(escapeJoyX * Math.PI / 6, -Math.PI / 9, Math.PI / 9),
                weapon: 'gun',
                queueAction: 'none',
                ready: true,
                reason: disengage ? 'Disengage from obstacle instead of circling into stall' : 'Immediate building collision risk'
            }, debugBase, [...tree, `selected: ${disengage ? 'obstacleDisengage' : 'collisionAvoid'}`], disengage ? 'obstacleDisengage' : 'collisionAvoid');
        }

        if (overrideMode === 'evade' && (self.ap < 85 || self.stalled || altitude < 12)) {
            return this.withDebug({
                state: 'manualEvadeRecover',
                statusText: `NPC: 人工迴避-恢復能量 AP ${Math.floor(self.ap)}`,
                throttle: self.heat > 75 ? 3 : 5,
                joyX: this.clamp(breakSide * 0.25, -0.35, 0.35),
                joyY: altitude < 18 ? 0.28 : 0,
                roll: this.clamp(breakSide * Math.PI / 6, -Math.PI / 6, Math.PI / 6),
                weapon: 'gun',
                queueAction: 'none',
                ready: true,
                reason: 'Manual evade would stall; recover energy first'
            }, debugBase, [...tree, 'selected: manualEvadeRecover'], 'manualEvadeRecover');
        }

        if (overrideMode === 'evade') {
            return this.withDebug({
                state: 'manualEvade',
                statusText: `NPC: 人工干預 EVADE`,
                throttle: self.heat > 72 ? 3 : 4,
                joyX: this.clamp(breakSide * 0.7, -0.8, 0.8),
                joyY: altitude < 24 ? 0.35 : 0.08,
                roll: this.clamp(breakSide * Math.PI / 5, -Math.PI / 5, Math.PI / 5),
                weapon: 'gun',
                queueAction: 'none',
                ready: true,
                reason: 'Manual override energy-preserving evade'
            }, debugBase, [...tree, 'selected: manualEvade'], 'manualEvade');
        }

        if (loopEval.loopTrap && coverInfo.collisionRisk !== 'high' && !groundRisk && !energyCritical) {
            const antiLoopFlare = canUseFlare && flareCooldownReady && !lineOfSightBlocked && actualMissileThreat;
            return this.withDebug({
                state: 'antiLoopBreak',
                statusText: `NPC: 脫離打圈 LOOP ${loopEval.loopCount}`,
                throttle: self.heat > 76 ? 3 : 4,
                joyX: this.clamp(breakSide * 0.9, -1, 1),
                joyY: altitude < 24 ? 0.28 : 0.08,
                roll: this.clamp(breakSide * Math.PI / 4, -Math.PI / 4, Math.PI / 4),
                weapon: hasArmedMissile ? 'missile' : 'gun',
                queueAction: antiLoopFlare ? 'flare' : 'none',
                ready: true,
                reason: 'Break repetitive circle trap'
            }, debugBase, [...tree, `selected: antiLoopBreak flare=${antiLoopFlare}`], 'antiLoopBreak');
        }

        const imminentMerge = distance < 42 && closureSpeed > 0.12;
        const riskyHeadOn = distance < 95 && headOnFactor > 0.46 && predictedSeparation < 32;
        const mandatoryMergeBreak =
            !lowAltitudeTacticalBan &&
            coverInfo.collisionRisk !== 'high' &&
            (
                (distance < 34 && closureSpeed > 0.04) ||
                (headOnFactor > 0.58 && predictedSeparation < 24)
            );
        const forwardCommitWindow =
            !lineOfSightBlocked &&
            localToEnemy.z > 0.86 &&
            angleToTarget < Math.PI / 8 &&
            distance > 34 &&
            distance < 62 &&
            predictedSeparation > 28 &&
            !riskyHeadOn &&
            !energyCritical &&
            !groundRisk;
        tree.push(`evadeGate: merge=${imminentMerge} headOn=${riskyHeadOn} mandatory=${mandatoryMergeBreak} sep=${predictedSeparation.toFixed(1)} commit=${forwardCommitWindow}`);
        urbanRouteCtx.mandatoryMergeBreak = mandatoryMergeBreak;
        const urbanRoute = this.pickUrbanRoute(teamId, urbanRouteCtx, debugBase, tree);
        if (urbanRoute) return urbanRoute;
        if (mandatoryMergeBreak || (coverInfo.collisionRisk !== 'high' && !lowAltitudeTacticalBan && !forwardCommitWindow && (imminentMerge || riskyHeadOn || predictedSeparation < 18))) {
            const hardBreak = mandatoryMergeBreak || distance < 28;
            return this.withDebug({
                state: hardBreak ? 'mandatoryMergeBreak' : 'mergeBreak',
                statusText: `NPC: 迎頭避撞 ${Math.floor(distance)}m`,
                throttle: self.heat > 76 ? 3 : 4,
                joyX: this.clamp(breakSide * (hardBreak ? 0.92 : 0.72), -1, 1),
                joyY: altitude < 24 ? 0.34 : (hardBreak ? 0.12 : 0.04),
                roll: this.clamp(breakSide * (hardBreak ? Math.PI / 4 : Math.PI / 5), -Math.PI / 4, Math.PI / 4),
                weapon: 'gun',
                queueAction: 'none',
                ready: true,
                reason: hardBreak ? 'Mandatory deconfliction before head-on collision' : 'Break merge before missile tactics'
            }, debugBase, [...tree, `selected: ${hardBreak ? 'mandatoryMergeBreak' : 'mergeBreak'}`], hardBreak ? 'mandatoryMergeBreak' : 'mergeBreak');
        }

        // Survival first.
        if (self.ap < 65 || self.stalled || altitude < 5) {
            return this.withDebug({
                state: 'recover',
                statusText: `NPC: 能量恢復 AP ${Math.floor(self.ap)}`,
                throttle: self.heat > 75 ? 3 : 5,
                joyX: this.clamp(horizontalBias * 0.18, -0.25, 0.25),
                joyY: altitude < 18 ? 0.28 : -0.05,
                roll: this.clamp(roll * 0.4, -Math.PI / 8, Math.PI / 8),
                weapon: 'gun',
                queueAction: 'none',
                ready: true,
                reason: 'Recover speed/altitude'
            }, debugBase, [...tree, 'selected: recover'], 'recover');
        }

        if (self.heat > 82) {
            return this.withDebug({
                state: 'cooldown',
                statusText: `NPC: 降溫 ${Math.floor(self.heat)}°C`,
                throttle: 2,
                joyX: this.clamp(horizontalBias * 0.45, -0.55, 0.55),
                joyY: verticalBias,
                roll,
                weapon: 'gun',
                queueAction: 'none',
                ready: true,
                reason: 'Cool engine'
            }, debugBase, [...tree, 'selected: cooldown'], 'cooldown');
        }

        const reacquireNeeded = !actualMissileThreat &&
            coverInfo.collisionRisk === 'low' &&
            !groundRisk &&
            !energyCritical &&
            angleToTarget > Math.PI / 3;
        tree.push(`reacquireGate: needed=${reacquireNeeded} localX=${debugBase.targetLocalX} localY=${debugBase.targetLocalY} localZ=${debugBase.targetLocalZ}`);
        if (reacquireNeeded) {
            return this.withDebug({
                state: 'reacquire',
                statusText: `NPC: 重新索敵 ${Math.floor(angleToTarget * 180 / Math.PI)}°`,
                throttle: self.heat > 72 ? 3 : 3,
                joyX: this.clamp(horizontalBias * 1.25, -1, 1),
                joyY: altitude < 24 ? 0.25 : this.clamp(verticalBias * 0.45, -0.2, 0.28),
                roll: this.clamp(horizontalBias * Math.PI / 4, -Math.PI / 4, Math.PI / 4),
                weapon: hasAnyMissile ? 'missile' : 'gun',
                powerPylons: hasAnyMissile && !hasArmedMissile,
                queueAction: 'none',
                ready: true,
                reason: 'Turn back toward target before weapon selection'
            }, debugBase, [...tree, 'selected: reacquire'], 'reacquire');
        }

        if (!sensor.seenNow && sensor.hasMemory && coverInfo.collisionRisk !== 'high') {
            return this.withDebug({
                state: 'memoryTrack',
                statusText: `NPC: 記憶追蹤 ${sensor.memoryTurnsLeft}T`,
                throttle: self.heat > 72 ? 3 : 4,
                joyX: this.clamp(horizontalBias * 0.85, -0.8, 0.8),
                joyY: altitude < 24 ? 0.2 : this.clamp(verticalBias * 0.3, -0.2, 0.22),
                roll: this.clamp(horizontalBias * Math.PI / 5, -Math.PI / 5, Math.PI / 5),
                weapon: hasAnyMissile ? 'missile' : 'gun',
                queueAction: 'none',
                ready: true,
                reason: 'Advance to last known target position'
            }, debugBase, [...tree, 'selected: memoryTrack'], 'memoryTrack');
        }

        const canOffensiveCommit =
            !actualMissileThreat &&
            !shouldFlareNow &&
            !lineOfSightBlocked &&
            localToEnemy.z > 0.88 &&
            angleToTarget < Math.PI / 9 &&
            distance < 58;
        tree.push(`missileThreat: active=${enemyMissileInFlight} queued=${enemyMissileQueued} ready=${enemyMissileReady} LOS=${lineOfSightBlocked} level=${threatLevel} score=${threatScore.toFixed(2)} reserve=${self.flareAmmo || 0} flareNow=${shouldFlareNow} commit=${canOffensiveCommit}`);
        if (missileThreatLikely && !canOffensiveCommit) {
            const useMaskPoint = maskUsable && !shouldFlareNow;
            const maskState = maskInfo.masked ? 'maskedHold' : maskInfo.state;
            const maskDirection = maskInfo.direction;
            const maskJoyX = maskDirection ? this.clamp(maskDirection.x * (maskState === 'maskIngress' ? 0.95 : 0.55), -0.8, 0.8) : this.clamp(horizontalBias * 0.2, -0.35, 0.35);
            const maskJoyY = maskDirection ? this.clamp(maskDirection.y * 0.35, -0.3, 0.3) : this.clamp(verticalBias * 0.18 + 0.1, -0.3, 0.3);
            return this.withDebug({
                state: shouldFlareNow ? 'defensiveFlare' : (useMaskPoint ? maskState : 'evade'),
                statusText: shouldFlareNow
                    ? `NPC: 飛彈威脅，釋放熱焰`
                    : (useMaskPoint
                        ? (maskState === 'maskIngress' ? 'NPC: 前往遮蔽點' : (maskState === 'maskedHold' ? 'NPC: 保持遮蔽' : 'NPC: 轉入遮蔽點'))
                        : 'NPC: 飛彈威脅，急轉規避'),
                throttle: useMaskPoint
                    ? (maskState === 'maskIngress' ? 4 : 3)
                    : (self.heat > 70 ? 3 : 4),
                joyX: useMaskPoint
                    ? maskJoyX
                    : this.clamp((-horizontalBias * 0.85) + (0.45 * breakSide), -1, 1),
                joyY: useMaskPoint
                    ? maskJoyY
                    : (altitude < 14 ? 0.6 : this.clamp(verticalBias * 0.2 + 0.25, -0.25, 0.55)),
                roll: useMaskPoint ? this.clamp(maskJoyX * Math.PI / 4, -Math.PI / 4, Math.PI / 4) : this.clamp(-roll, -Math.PI / 4, Math.PI / 4),
                weapon: hasArmedMissile ? 'missile' : 'gun',
                queueAction: shouldFlareNow ? 'flare' : 'none',
                ready: true,
                reason: 'Likely incoming missile'
            }, debugBase, [...tree, `selected: ${shouldFlareNow ? 'defensiveFlare' : (useMaskPoint ? maskState : 'evadeNoFlare')}`], shouldFlareNow ? 'defensiveFlare' : (useMaskPoint ? maskState : 'evade'));
        }

        const stealthAdvanceWindow = enemyMissileReady && maskUsable && maskCoverAllowed && distance > 55 && distance < 160 && !actualMissileThreat;
        tree.push(`stealthAdvance: enemyMsl=${enemyMissileReady} maskUsable=${maskUsable} window=${stealthAdvanceWindow}`);
        if (stealthAdvanceWindow) {
            const maskState = maskInfo.masked ? 'maskedHold' : maskInfo.state;
            const maskJoyX = this.clamp(maskInfo.direction.x * (maskState === 'maskIngress' ? 0.9 : 0.55), -0.75, 0.75);
            const maskJoyY = this.clamp(maskInfo.direction.y * 0.25, -0.25, 0.25);
            return this.withDebug({
                state: maskState,
                statusText: maskState === 'maskIngress' ? 'NPC: 隱蔽前進' : (maskState === 'maskedHold' ? 'NPC: 遮蔽保持' : 'NPC: 進入遮蔽角'),
                throttle: maskState === 'maskIngress' ? 4 : 3,
                joyX: maskJoyX,
                joyY: maskJoyY,
                roll: this.clamp(maskJoyX * Math.PI / 4, -Math.PI / 4, Math.PI / 4),
                weapon: 'gun',
                queueAction: 'none',
                ready: true,
                reason: 'Advance under building mask'
            }, debugBase, [...tree, `selected: ${maskState}`], maskState);
        }

        const gunAngleRad = (tuning.gunAngle * Math.PI / 180);
        const gunWindow = distance < tuning.gunRange && angleToTarget < gunAngleRad && predictedSeparation > 14 && headOnFactor < 0.52;
        const closeDogfight = distance < (tuning.gunRange + 10);
        tree.push(`gunGate: window=${gunWindow} close=${closeDogfight} override=${overrideMode === 'gun'}`);
        if (overrideMode !== 'missile' && !mandatoryMergeBreak && (rangeMode === 'gun' || (gunWindow && closeDogfight))) {
            return this.withDebug({
                state: 'gunAttack',
                statusText: `NPC: 近戰機砲 ${Math.floor(distance)}m`,
                throttle: distance < 24 ? 2 : 3,
                joyX: this.clamp(horizontalBias * 0.42, -0.55, 0.55),
                joyY: this.clamp(verticalBias * 0.35, -0.25, 0.35),
                roll: this.clamp(horizontalBias * Math.PI / 5, -Math.PI / 5, Math.PI / 5),
                weapon: 'gun',
                queueAction: 'gun',
                ready: true,
                reason: 'Dogfight range prefers gun over missile prep'
            }, debugBase, [...tree, 'selected: gunAttack-close'], 'gunAttack');
        }

        const missileAngleRad = (tuning.missileAngle * Math.PI / 180);
        const frontAspectPenalty = headOnFactor > 0.45 && predictedSeparation < 42;
        const missilePrepWindow = hasAnyMissile && !hasArmedMissile && distance >= tuning.missileMinRange && distance < (tuning.missileMaxRange + 65) && angleToTarget < Math.PI / 2 && rangeMode === 'missile';
        const missileAttackWindow = hasArmedMissile && missileLock && !frontAspectPenalty && distance >= tuning.missileMinRange && distance <= tuning.missileMaxRange && angleToTarget <= missileAngleRad;
        tree.push(`missileGate: any=${hasAnyMissile} lock=${missileLock} prep=${missilePrepWindow} attack=${missileAttackWindow} frontPenalty=${frontAspectPenalty} armed=${hasArmedMissile} dist=${distance.toFixed(1)} ang=${(angleToTarget * 180 / Math.PI).toFixed(1)}`);

        if ((overrideMode === 'missile' || missilePrepWindow || missileAttackWindow) && hasAnyMissile) {
            const shouldShootMissile = hasArmedMissile && (overrideMode === 'missile' ? missileLock : missileAttackWindow);
            return this.withDebug({
                state: shouldShootMissile ? 'missileAttack' : 'missilePrep',
                statusText: overrideMode === 'missile'
                    ? (shouldShootMissile ? `NPC: 人工 FOX-2 LOCK` : `NPC: 人工飛彈對準中`)
                    : (shouldShootMissile ? `NPC: FOX-2 LOCK ${Math.floor(distance)}m` : 'NPC: 飛彈通電/保持角度'),
                throttle: self.heat > 68 ? 3 : 3,
                joyX: shouldShootMissile ? this.clamp(horizontalBias * 0.25, -0.35, 0.35) : this.clamp(horizontalBias * 1.05, -1, 1),
                joyY: shouldShootMissile ? this.clamp(verticalBias * 0.2, -0.18, 0.22) : this.clamp(verticalBias * 0.4, -0.25, 0.3),
                roll: shouldShootMissile ? this.clamp(roll * 0.35, -Math.PI / 8, Math.PI / 8) : this.clamp(horizontalBias * Math.PI / 4, -Math.PI / 4, Math.PI / 4),
                weapon: 'missile',
                powerPylons: !hasArmedMissile,
                queueAction: shouldShootMissile ? 'missile' : 'none',
                singleMissile: shouldShootMissile,
                ready: true,
                reason: shouldShootMissile ? 'Missile seeker lock confirmed' : 'Power pylons or keep turning for lock'
            }, debugBase, [...tree, `selected: ${shouldShootMissile ? 'missileAttack' : 'missilePrep'}`], shouldShootMissile ? 'missileAttack' : 'missilePrep');
        }

        if (overrideMode === 'gun' || gunWindow) {
            return this.withDebug({
                state: 'gunAttack',
                statusText: overrideMode === 'gun' ? 'NPC: 人工干預 GUN' : `NPC: 機砲窗口 ${Math.floor(distance)}m`,
                throttle: distance < 20 ? 2 : 4,
                joyX: this.clamp(horizontalBias * 0.36, -0.45, 0.45),
                joyY: verticalBias * 0.32,
                roll,
                weapon: 'gun',
                queueAction: 'gun',
                ready: true,
                reason: 'Gun solution available'
            }, debugBase, [...tree, 'selected: gunAttack'], 'gunAttack');
        }

        return this.withDebug({
            state: 'intercept',
            statusText: `NPC: 轉向攔截 ${Math.floor(distance)}m`,
            throttle: distance > 90 && self.heat < 55 ? 5 : 4,
            joyX: this.clamp(horizontalBias * (0.8 + tuning.interceptTurnGain), -1, 1),
            joyY: this.clamp(verticalBias * (0.75 + tuning.interceptTurnGain * 0.4), -0.7, 0.7),
            roll,
            weapon: 'gun',
            queueAction: 'none',
            ready: true,
            reason: 'Close distance and align nose'
        }, debugBase, [...tree, 'selected: intercept'], 'intercept');
    },

    normalizePolicyMode(mode) {
        return ['heuristic', 'hybrid'].includes(mode) ? mode : 'heuristic';
    },

    getPolicyMode(teamId) {
        const team = (typeof GameContext !== 'undefined' && GameContext.getTeam) ? GameContext.getTeam(teamId) : null;
        return this.normalizePolicyMode(team && team.aiPolicyMode ? team.aiPolicyMode : 'heuristic');
    },

    evaluatePolicyUtility(action, self, enemy) {
        const tuning = this.getTuning();
        if (!action || !self || !enemy || !self.position || !enemy.position || !self.forward) return -999;
        const selfPos = this.toVector3(self.position);
        const enemyPos = this.toVector3(enemy.position);
        const selfForward = this.toVector3(self.forward).normalize();
        const toEnemy = enemyPos.clone().sub(selfPos);
        const distance = toEnemy.length();
        if (distance < 0.001) return 0;
        const angleDeg = selfForward.angleTo(toEnemy.normalize()) * 180 / Math.PI;
        const ap = Number(self.ap || self.speed || 100);
        const throttle = Number(action.throttle || 3);
        const joyMag = Math.abs(Number(action.joyX || 0)) + Math.abs(Number(action.joyY || 0));

        let score = 0;
        score += this.clamp((130 - distance) / 130, -1, 1) * 55;
        score += this.clamp((80 - angleDeg) / 80, -1, 1) * 40;
        if (action.queueAction === 'missile') score += (distance > 30 && distance < 95 && angleDeg < 28) ? 45 : -35;
        if (action.queueAction === 'gun') score += (distance < 46 && angleDeg < 22) ? 30 : -22;
        if (ap < 70 && throttle >= 4) score += 18;
        if (ap < 58 && joyMag > 1.0) score -= (22 + tuning.climbPenalty * 0.75);
        if (ap < 55 && throttle === 5) score -= 34;
        if (action.state && String(action.state).includes('recover')) score += (10 + tuning.stallRecoverBonus * 0.45);
        return Number(score.toFixed(1));
    },

    buildHybridCandidates(teamId, baseAction, battleState) {
        const tuning = this.getTuning();
        const self = battleState && battleState.teams ? battleState.teams[teamId] : null;
        const enemy = battleState && battleState.teams ? battleState.teams[this.getEnemyId(teamId)] : null;
        if (!self || !enemy || !self.position || !enemy.position) return [baseAction];
        const selfPos = this.toVector3(self.position);
        const enemyPos = this.toVector3(enemy.position);
        const selfForward = this.toVector3(self.forward).normalize();
        const toEnemy = enemyPos.clone().sub(selfPos);
        const dist = toEnemy.length();
        const dir = toEnemy.clone().normalize();
        const angle = selfForward.angleTo(dir) * 180 / Math.PI;
        const local = dir.clone();
        const liveSelf = (typeof GameContext !== 'undefined' && GameContext.getTeam) ? GameContext.getTeam(teamId) : null;
        if (liveSelf && liveSelf.wrapper) local.applyQuaternion(liveSelf.wrapper.quaternion.clone().invert()).normalize();
        const hBias = this.clamp(-local.x * 1.15, -1, 1);
        const vBias = this.clamp(local.y * 0.75, -0.6, 0.6);
        const hasArmedMissile = (self.pylons || []).some(p => p.state === 'armed');
        const hasAnyMissile = hasArmedMissile || (self.pylons || []).some(p => p.state === 'standby');

        const press = {
            ...baseAction,
            state: 'hybridPress',
            statusText: `NPC: HYBRID 壓制 ${Math.floor(dist)}m`,
            throttle: self.heat > 70 ? 3 : 4,
            joyX: this.clamp(hBias * (0.72 + tuning.hybridAggression * 0.65), -1, 1),
            joyY: this.clamp(vBias, -0.35, 0.35),
            roll: this.clamp(hBias * Math.PI / 4, -Math.PI / 4, Math.PI / 4),
            weapon: (hasAnyMissile && dist > 58 && dist < 125) ? 'missile' : 'gun',
            queueAction: (hasArmedMissile && dist > 36 && dist < 90 && angle < 24) ? 'missile' : ((dist < 40 && angle < 20) ? 'gun' : 'none'),
            ready: true,
            reason: 'Hybrid candidate: pressure and close angle'
        };
        const conserve = {
            ...baseAction,
            state: 'hybridConserve',
            statusText: `NPC: HYBRID 節能轉位`,
            throttle: self.heat > 80 ? 2 : 3,
            joyX: this.clamp(hBias * 0.5, -0.55, 0.55),
            joyY: selfPos.y < 24 ? 0.18 : this.clamp(vBias * 0.25, -0.18, 0.22),
            roll: this.clamp(hBias * Math.PI / 8, -Math.PI / 8, Math.PI / 8),
            weapon: hasAnyMissile ? 'missile' : 'gun',
            queueAction: 'none',
            ready: true,
            reason: 'Hybrid candidate: conserve AP and reposition'
        };
        return [baseAction, press, conserve];
    },

    applyPolicyMode(teamId, action, battleState = GameContext.getSerializableBattleState()) {
        const mode = this.getPolicyMode(teamId);
        if (mode === 'heuristic' || !action) {
            if (action) {
                action.debug = {
                    ...(action.debug || {}),
                    policy: {
                        mode,
                        selectedState: action.state || 'unknown',
                        baseState: action.state || 'unknown',
                        selectedScore: null,
                        overridden: false
                    }
                };
            }
            return action;
        }

        const hardSafetyStates = new Set([
            'emergencyPullUp',
            'obstacleEmergencyEscape',
            'postGroundClimbOut',
            'terrainEscape',
            'groundAvoid',
            'collisionAvoid',
            'stallBreakout',
            'energyRecover',
            'recover',
            'manualEvadeRecover',
            'mandatoryMergeBreak',
            'obstacleEnergyClimb',
            'urbanPreemptiveAvoid',
            'urbanBrakeTurn',
            'urbanClimbingTurn',
            'urbanRouteEscape',
            'altitudeBandLevelOut',
            'defensiveFlare'
        ]);
        if (hardSafetyStates.has(action.state)) {
            action.debug = {
                ...(action.debug || {}),
                policy: {
                    mode,
                    selectedState: action.state || 'unknown',
                    baseState: action.state || 'unknown',
                    selectedScore: null,
                    overridden: false,
                    lockedBySafety: true
                }
            };
            return action;
        }

        const self = battleState && battleState.teams ? battleState.teams[teamId] : null;
        const enemy = battleState && battleState.teams ? battleState.teams[this.getEnemyId(teamId)] : null;
        if (!self || !enemy) return action;

        const candidates = this.buildHybridCandidates(teamId, action, battleState);
        let bestAction = action;
        let bestScore = this.evaluatePolicyUtility(action, self, enemy);
        for (let i = 1; i < candidates.length; i++) {
            const score = this.evaluatePolicyUtility(candidates[i], self, enemy);
            if (score > bestScore) {
                bestScore = score;
                bestAction = candidates[i];
            }
        }

        const selected = bestAction === action ? action : {
            ...bestAction,
            debug: action.debug,
            policyOverrideFrom: action.state || 'unknown'
        };
        const baseTree = (action.debug && Array.isArray(action.debug.tree)) ? action.debug.tree : [];
        selected.debug = {
            ...(action.debug || {}),
            policy: {
                mode,
                selectedState: selected.state || 'unknown',
                baseState: action.state || 'unknown',
                selectedScore: bestScore,
                overridden: bestAction !== action
            },
            tree: [
                ...baseTree,
                `policyEval: mode=${mode} selected=${selected.state || 'unknown'} base=${action.state || 'unknown'} score=${bestScore} override=${bestAction !== action}`
            ]
        };
        return selected;
    },

    run(teamId) {
        const battleState = GameContext.getSerializableBattleState();
        const action = this.decide(teamId, battleState);
        const policyAction = this.applyPolicyMode(teamId, action, battleState);
        const safeAction = this.chooseSafeAction(teamId, policyAction);
        const team = (typeof GameContext !== 'undefined' && GameContext.getTeam) ? GameContext.getTeam(teamId) : null;
        if (team && team.wrapper && safeAction) {
            const selfPos = team.wrapper.position;
            const selfForward = new THREE.Vector3(0, 0, 1).applyQuaternion(team.wrapper.quaternion).normalize();
            const coverInfo = this.getCoverInfo(selfPos, selfForward, team.ap || team.speed || 120);
            this.adjustActionForCombatBand(safeAction, selfPos.y, coverInfo);
        }
        GameContext.stateMachine.applyPilotAction(teamId, safeAction);
        return safeAction;
    }
};
