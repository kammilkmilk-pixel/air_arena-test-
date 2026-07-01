// ============================================================================
// pilot-ai.js - MVP NPC Pilot (FSM + lightweight utility)
// ============================================================================

window.AirArenaAI = {
    // Per-team memory used for non-cheating constant-velocity estimates.
    trackMemory: {},
    weaponRangeMemory: {},
    raycaster: new THREE.Raycaster(),

    clamp(value, min, max) {
        return Math.max(min, Math.min(max, value));
    },

    toVector3(raw) {
        return raw ? new THREE.Vector3(raw.x, raw.y, raw.z) : new THREE.Vector3();
    },

    getEnemyId(teamId) {
        return teamId === 'red' ? 'blue' : 'red';
    },

    getTrackKey(teamId) {
        return `${teamId}->${this.getEnemyId(teamId)}`;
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

    evaluateActionSafety(teamId, action) {
        const team = (typeof GameContext !== 'undefined' && GameContext.getTeam) ? GameContext.getTeam(teamId) : null;
        const enemy = (typeof GameContext !== 'undefined' && GameContext.getTeam) ? GameContext.getTeam(this.getEnemyId(teamId)) : null;
        if (!team || !team.wrapper || typeof simulateFlight !== 'function') {
            return { score: 0, safe: true, minAltitude: null, buildingHit: false, finalAP: null };
        }

        const command = this.actionToCommand(team, action);
        const sim = simulateFlight(team, [command]);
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
        const base = { weapon: 'gun', queueAction: 'none', ready: true };
        const teamForwardY = team.wrapper ? new THREE.Vector3(0, 0, 1).applyQuaternion(team.wrapper.quaternion).y : 0;
        const lowEnergy = (team.ap || 120) < 75;
        const candidates = [
            action,
            { ...base, state: 'safetyLevelOut', statusText: 'NPC: 安全預演-放平加速', throttle: team.heat > 78 ? 3 : 5, joyX: 0, joyY: 0.05, roll: 0, reason: 'Safety fallback level-out' },
            { ...base, state: 'safetyShallowClimb', statusText: 'NPC: 安全預演-淺爬升', throttle: team.heat > 78 ? 3 : 4, joyX: 0, joyY: 0.18, roll: 0, reason: 'Safety fallback shallow climb' },
            { ...base, state: 'safetyUnclimb', statusText: 'NPC: 安全預演-放平回能', throttle: team.heat > 78 ? 3 : 4, joyX: 0, joyY: team.wrapper && team.wrapper.position.y > 24 ? -0.08 : 0, roll: 0, reason: 'Safety fallback break climb loop' },
            { ...base, state: 'safetyBreakLeft', statusText: 'NPC: 安全預演-左脫離', throttle: 4, joyX: -0.55, joyY: 0.12, roll: -Math.PI / 6, reason: 'Safety fallback left break' },
            { ...base, state: 'safetyBreakRight', statusText: 'NPC: 安全預演-右脫離', throttle: 4, joyX: 0.55, joyY: 0.12, roll: Math.PI / 6, reason: 'Safety fallback right break' }
        ];
        const originalEval = this.evaluateActionSafety(teamId, action);
        const protectedStates = new Set([
            'emergencyPullUp',
            'terrainEscape',
            'groundAvoid',
            'collisionAvoid',
            'energyRecover',
            'recover',
            'manualEvadeRecover'
        ]);
        if (protectedStates.has(action.state)) {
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
        if (originalEval.safe && originalEval.score > 20) {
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
            const safety = this.evaluateActionSafety(teamId, candidate);
            if (!bestEval || safety.score > bestEval.score) {
                bestEval = safety;
                bestAction = candidate;
            }
        });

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
        for (let i = 0; i < obstacles.length; i++) {
            const obj = obstacles[i];
            if (!obj) continue;
            box.setFromObject(obj);
            box.clampPoint(selfPos, clampedPoint);
            const dist = clampedPoint.distanceTo(selfPos);
            if (dist < info.distance) {
                info.available = true;
                info.distance = dist;
                nearestPoint.copy(clampedPoint);
            }
        }

        if (info.available) {
            const awayFromBuilding = nearestPoint.clone().sub(selfPos);
            if (awayFromBuilding.lengthSq() < 0.0001) {
                // If the aircraft is inside/touching a building bounding box, the
                // closest point is itself. Use a stable upward escape instead of
                // an undefined side vector.
                info.direction = new THREE.Vector3(0, 1, 0);
            } else {
                info.direction = awayFromBuilding.normalize();
            }
            if (info.distance < 12) {
                info.collisionRisk = 'high';
                info.mode = 'collisionAvoid';
            } else if (info.distance < 22) {
                info.collisionRisk = 'medium';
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
            info.forwardDistance = hits[0].distance;
            if (info.forwardDistance < 28) info.collisionRisk = 'high';
            else if (info.forwardDistance < 46 && info.collisionRisk !== 'high') info.collisionRisk = 'medium';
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

    updateEnemyTrack(teamId, enemyPos) {
        const key = this.getTrackKey(teamId);
        const prev = this.trackMemory[key];
        const velocity = prev ? enemyPos.clone().sub(prev.pos) : new THREE.Vector3(0, 0, 0);
        this.trackMemory[key] = { pos: enemyPos.clone(), velocity };
        return this.trackMemory[key];
    },

    predictEnemyPosition(teamId, enemyPos, leadTurns) {
        const track = this.updateEnemyTrack(teamId, enemyPos);
        return enemyPos.clone().add(track.velocity.clone().multiplyScalar(leadTurns));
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
        const acConfig = (typeof CONFIG !== 'undefined' && CONFIG.aircrafts) ? CONFIG.aircrafts[self.type || 'mig21'] : null;
        const maxPitchCmd = acConfig ? acConfig.maxPitch : Math.PI / 3;
        const coverInfo = this.getCoverInfo(selfPos, selfForward, self.ap || self.speed || 120);

        const enemyLeadPos = this.predictEnemyPosition(teamId, enemyPos, 0.8);
        const toEnemy = enemyLeadPos.clone().sub(selfPos);
        const distance = toEnemy.length();
        const toEnemyNorm = toEnemy.clone().normalize();
        const localToEnemy = toEnemyNorm.clone();
        if (liveSelf && liveSelf.wrapper) {
            localToEnemy.applyQuaternion(liveSelf.wrapper.quaternion.clone().invert()).normalize();
        }
        const angleToTarget = selfForward.angleTo(toEnemyNorm);
        const altitude = selfPos.y;
        const targetAbove = enemyLeadPos.y - selfPos.y;

        const selfSpeedStep = (self.speed || self.ap || 100) * 0.015 / 100;
        const enemySpeedStep = (enemy.speed || enemy.ap || 100) * 0.015 / 100;
        const selfVel = selfForward.clone().multiplyScalar(selfSpeedStep);
        const enemyVel = enemyForward.clone().multiplyScalar(enemySpeedStep);
        const relativeVel = selfVel.clone().sub(enemyVel);
        const closureSpeed = relativeVel.dot(toEnemyNorm);
        const predictedSeparation = distance - (closureSpeed * 40);
        const headOnFactor = enemyForward.dot(selfPos.clone().sub(enemyPos).normalize());
        const overrideMode = self.aiManualOverride || 'auto';
        const enemyToSelf = selfPos.clone().sub(enemyPos).normalize();
        const enemyAspectToSelf = enemyForward.angleTo(enemyToSelf);
        const enemyMissileArmed = (enemy.pylons || []).some(p => p.state === 'armed');
        const enemyMissileStandby = (enemy.pylons || []).some(p => p.state === 'standby');
        const enemyMissileReady = enemyMissileArmed || enemyMissileStandby;
        const enemyMissileQueued = enemy.queuedAction === 'missile';
        const enemyMissileInFlight = (enemy.activeMissiles || []).some(m => m.active && !m.exploded);
        const enemyCanLaunchSoon = enemy.weapon === 'missile' && enemyMissileReady && enemyAspectToSelf < Math.PI / 3 && distance < 95;
        const predictedShotWindow = enemy.weapon === 'missile' && enemyMissileReady && distance < 105 && headOnFactor > 0.45 && predictedSeparation < 30;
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
        const urgentMissileThreat = actualMissileThreat || (threatLevel === 'high' && distance < flareUseDistance);
        const shouldSaveFlare = lowFlareReserve && !urgentMissileThreat;
        const turnNo = (typeof GameContext !== 'undefined' && GameContext.state) ? Number(GameContext.state.currentTurn || 1) : 1;
        const lastFlareTurn = liveSelf ? Number(liveSelf.aiLastFlareTurn || -99) : -99;
        const flareCooldownReady = (turnNo - lastFlareTurn) >= 2;
        const terrainSafeForMask = altitude > 30 && coverInfo.collisionRisk === 'low' && selfForward.y > -0.2;
        const maskUsable = terrainSafeForMask && maskInfo.available && maskInfo.score >= 55 && !maskInfo.pathBlocked;
        const shouldFlareNow = canUseFlare && flareCooldownReady && !lineOfSightBlocked && !shouldSaveFlare && missileThreatLikely && urgentMissileThreat && !maskUsable;
        const missileLockRange = (typeof CONFIG !== 'undefined' && CONFIG.weapons && CONFIG.weapons.fox2 && CONFIG.weapons.fox2.seekerRange) ? CONFIG.weapons.fox2.seekerRange : 60;
        const missileLockAngle = (typeof CONFIG !== 'undefined' && CONFIG.weapons && CONFIG.weapons.fox2 && CONFIG.weapons.fox2.seekerAngle) ? CONFIG.weapons.fox2.seekerAngle : Math.PI / 12;
        const missileLock = distance > 25 && distance <= missileLockRange && angleToTarget <= missileLockAngle && !lineOfSightBlocked && localToEnemy.z > 0.82;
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
            terrainSafeForMask: terrainSafeForMask ? 1 : 0
        };
        const tree = [];
        tree.push(`recoverGate: ap=${Math.floor(self.ap)} stalled=${!!self.stalled} alt=${altitude.toFixed(1)}`);
        tree.push(`coverGate: dist=${debugBase.coverDistance} fwd=${debugBase.coverForwardDistance} risk=${coverInfo.collisionRisk} mode=${coverInfo.mode}`);
        tree.push(`maskGate: score=${debugBase.maskScore} dist=${debugBase.maskDistance} turn=${debugBase.maskTurnCost} blocked=${!!debugBase.maskPathBlocked} state=${debugBase.maskState}`);

        const horizontalBias = this.clamp(-localToEnemy.x * 1.25, -1, 1);
        const verticalBias = this.clamp(localToEnemy.y * 0.85, -0.65, 0.65);
        const roll = this.clamp(horizontalBias * 0.42, -Math.PI / 4, Math.PI / 4);
        const breakSide = teamId === 'red' ? 1 : -1;
        const hasArmedMissile = (self.pylons || []).some(p => p.state === 'armed');
        const hasStandbyMissile = (self.pylons || []).some(p => p.state === 'standby');
        const hasAnyMissile = hasArmedMissile || hasStandbyMissile;
        const rangeMode = this.updateWeaponRangeMode(teamId, distance);
        tree.push(`rangeMode: ${rangeMode} dist=${distance.toFixed(1)}`);
        const energyCritical = self.stalled || self.ap < 52;
        const energyLow = self.ap < 65;
        const steepClimb = selfForward.y > 0.42;
        tree.push(`energyGate: critical=${energyCritical} low=${energyLow} steepClimb=${steepClimb}`);

        const groundRisk = altitude < 24 || (selfForward.y < -0.08 && altitude < 65);
        tree.push(`groundGate: alt=${altitude.toFixed(1)} fwdY=${selfForward.y.toFixed(2)} risk=${groundRisk}`);

        if (altitude < 20 || (altitude < 45 && selfForward.y < -0.2)) {
            return this.withDebug({
                state: 'emergencyPullUp',
                statusText: `NPC: 緊急拉起 ${altitude.toFixed(1)}m`,
                throttle: 2,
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

        if (coverInfo.distance < 3 || (coverInfo.collisionRisk === 'high' && altitude < 22)) {
            return this.withDebug({
                state: 'terrainEscape',
                statusText: `NPC: 地形脫離 ALT ${altitude.toFixed(1)} CVR ${debugBase.coverDistance}m`,
                throttle: 2,
                joyX: 0,
                joyY: altitude < 28 ? 0.8 : 0.45,
                pitchCmd: -maxPitchCmd * 0.8,
                roll: 0,
                weapon: 'gun',
                queueAction: 'none',
                ready: true,
                reason: 'Too close to terrain/building for lateral evade'
            }, debugBase, [...tree, 'selected: terrainEscape'], 'terrainEscape');
        }

        if (energyCritical && altitude > 18 && coverInfo.collisionRisk !== 'high') {
            return this.withDebug({
                state: 'energyRecover',
                statusText: `NPC: 失速/低速恢復 AP ${Math.floor(self.ap)}`,
                throttle: self.heat > 78 ? 3 : 5,
                joyX: 0,
                joyY: altitude < 28 ? 0.22 : -0.05,
                roll: 0,
                weapon: 'gun',
                queueAction: 'none',
                ready: true,
                reason: 'Recover energy before maneuvering'
            }, debugBase, [...tree, 'selected: energyRecover'], 'energyRecover');
        }

        if (groundRisk && coverInfo.collisionRisk !== 'high') {
            const recoveryThrottle = self.heat > 78 ? 2 : (energyLow ? 3 : 3);
            const safePull = energyLow ? 0.28 : (steepClimb ? 0.08 : 0.48);
            return this.withDebug({
                state: 'groundAvoid',
                statusText: `NPC: 地面避撞 ${altitude.toFixed(1)}m`,
                throttle: recoveryThrottle,
                joyX: 0,
                joyY: safePull,
                pitchCmd: -maxPitchCmd * (energyLow ? 0.45 : 0.3),
                roll: 0,
                weapon: 'gun',
                queueAction: 'none',
                ready: true,
                reason: 'Ground avoidance has priority'
            }, debugBase, [...tree, 'selected: groundAvoid'], 'groundAvoid');
        }

        if (coverInfo.collisionRisk === 'high') {
            const obstacleDir = coverInfo.direction || new THREE.Vector3(breakSide, 0, 0);
            const sideSign = Math.sign(selfForward.clone().cross(obstacleDir).y || breakSide);
            const lowAltitude = altitude < 18;
            return this.withDebug({
                state: 'collisionAvoid',
                statusText: `NPC: 建築物避撞 ${debugBase.coverForwardDistance}m`,
                throttle: self.heat > 78 ? 3 : (lowAltitude ? 5 : 4),
                joyX: lowAltitude ? this.clamp(sideSign * 0.25, -0.35, 0.35) : this.clamp(sideSign * 0.85, -0.9, 0.9),
                joyY: lowAltitude ? 0.45 : (energyLow ? 0.18 : 0.25),
                roll: lowAltitude ? this.clamp(sideSign * Math.PI / 10, -Math.PI / 10, Math.PI / 10) : this.clamp(sideSign * Math.PI / 5, -Math.PI / 5, Math.PI / 5),
                weapon: 'gun',
                queueAction: 'none',
                ready: true,
                reason: 'Immediate building collision risk'
            }, debugBase, [...tree, 'selected: collisionAvoid'], 'collisionAvoid');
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

        const imminentMerge = distance < 42 && closureSpeed > 0.12;
        const riskyHeadOn = distance < 95 && headOnFactor > 0.46 && predictedSeparation < 32;
        tree.push(`evadeGate: merge=${imminentMerge} headOn=${riskyHeadOn} sep=${predictedSeparation.toFixed(1)}`);
        if (coverInfo.collisionRisk !== 'high' && (imminentMerge || riskyHeadOn || predictedSeparation < 18)) {
            return this.withDebug({
                state: 'mergeBreak',
                statusText: `NPC: 迎頭避撞 ${Math.floor(distance)}m`,
                throttle: self.heat > 76 ? 3 : 4,
                joyX: this.clamp(breakSide * 1.0, -1, 1),
                joyY: altitude < 24 ? 0.3 : 0.05,
                roll: this.clamp(breakSide * Math.PI / 4, -Math.PI / 4, Math.PI / 4),
                weapon: 'gun',
                queueAction: 'none',
                ready: true,
                reason: 'Break merge before missile tactics'
            }, debugBase, [...tree, 'selected: mergeBreak'], 'mergeBreak');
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

        tree.push(`missileThreat: active=${enemyMissileInFlight} queued=${enemyMissileQueued} ready=${enemyMissileReady} LOS=${lineOfSightBlocked} level=${threatLevel} score=${threatScore.toFixed(2)} reserve=${self.flareAmmo || 0} flareNow=${shouldFlareNow}`);
        if (missileThreatLikely) {
            const useMaskPoint = maskUsable && !shouldFlareNow && coverInfo.collisionRisk === 'low';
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

        const stealthAdvanceWindow = enemyMissileReady && maskUsable && coverInfo.collisionRisk === 'low' && distance > 55 && distance < 160 && !actualMissileThreat;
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

        const gunWindow = distance < 42 && angleToTarget < Math.PI / 7 && predictedSeparation > 14 && headOnFactor < 0.52;
        const closeDogfight = distance < 52;
        tree.push(`gunGate: window=${gunWindow} close=${closeDogfight} override=${overrideMode === 'gun'}`);
        if (overrideMode !== 'missile' && (rangeMode === 'gun' || (gunWindow && closeDogfight))) {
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

        const missilePrepWindow = hasAnyMissile && !hasArmedMissile && distance >= 58 && distance < 165 && angleToTarget < Math.PI / 2 && rangeMode === 'missile';
        const missileAttackWindow = hasArmedMissile && missileLock && distance >= 30;
        tree.push(`missileGate: any=${hasAnyMissile} lock=${missileLock} prep=${missilePrepWindow} attack=${missileAttackWindow} armed=${hasArmedMissile} dist=${distance.toFixed(1)} ang=${(angleToTarget * 180 / Math.PI).toFixed(1)}`);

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
            joyX: horizontalBias,
            joyY: verticalBias,
            roll,
            weapon: 'gun',
            queueAction: 'none',
            ready: true,
            reason: 'Close distance and align nose'
        }, debugBase, [...tree, 'selected: intercept'], 'intercept');
    },

    run(teamId) {
        const action = this.decide(teamId);
        const safeAction = this.chooseSafeAction(teamId, action);
        GameContext.stateMachine.applyPilotAction(teamId, safeAction);
        return safeAction;
    }
};
