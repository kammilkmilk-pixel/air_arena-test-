#!/usr/bin/env node
/**
 * ai-regression.js
 *
 * Deterministic AI curriculum regression runner.
 * This is a fast Node-side surrogate for repeated safety checks. It does not
 * replace full in-game validation, but it gives every AI change a repeatable
 * crash/stall/urban-pressure score before manual testing.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const CURRICULUM_FILE = path.join(ROOT, 'tools', 'curriculum', 'ai-curriculum.json');
const TUNING_FILE = path.join(ROOT, 'js', 'ai', 'pilot-tuning.local.js');
const sharedDefaults = require(path.join(ROOT, 'js', 'ai', 'pilot-tuning-defaults.js'));
const PARAM_KEYS = sharedDefaults.PARAM_KEYS;
const DEFAULT_PARAMS = Object.fromEntries(PARAM_KEYS.map((key) => [key, sharedDefaults[key]]));

const DEFAULTS = {
    seed: 20260707,
    runs: null,
    episodes: null,
    turns: null,
    stage: 'all',
    out: path.join(__dirname, 'reports', `regression-${Date.now()}.json`)
};

function parseArgs(argv) {
    const args = { ...DEFAULTS };
    for (let i = 2; i < argv.length; i++) {
        const key = argv[i];
        const value = argv[i + 1];
        if (!key.startsWith('--')) continue;
        const name = key.slice(2);
        if (!(name in args) || value === undefined || value.startsWith('--')) continue;
        args[name] = ['seed', 'runs', 'episodes', 'turns'].includes(name) ? Number(value) : value;
        i++;
    }
    return args;
}

function mulberry32(seed) {
    let t = seed >>> 0;
    return function rand() {
        t += 0x6D2B79F5;
        let r = Math.imul(t ^ (t >>> 15), 1 | t);
        r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
        return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
    };
}

function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
}

function pickRange(rand, min, max) {
    return min + (max - min) * rand();
}

function loadJson(filePath) {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function loadTuningParams() {
    const params = { ...DEFAULT_PARAMS };
    if (!fs.existsSync(TUNING_FILE)) {
        return { params, source: 'built-in-defaults' };
    }
    const raw = fs.readFileSync(TUNING_FILE, 'utf8');
    for (const key of PARAM_KEYS) {
        const match = raw.match(new RegExp(`${key}:\\s*([-+]?\\d*\\.?\\d+)`));
        if (match) params[key] = Number(match[1]);
    }
    return { params, source: path.relative(ROOT, TUNING_FILE) };
}

function headingToVector(heading) {
    return { x: Math.sin(heading), z: Math.cos(heading) };
}

function normalizeAngle(angle) {
    let a = angle;
    while (a > Math.PI) a -= Math.PI * 2;
    while (a < -Math.PI) a += Math.PI * 2;
    return a;
}

function angleToTarget(state) {
    const desired = Math.atan2(state.enemyX - state.x, state.enemyZ - state.z);
    return normalizeAngle(desired - state.heading);
}

function distanceToEnemy(state) {
    return Math.hypot(state.enemyX - state.x, state.enemyZ - state.z);
}

function makeObstacle(x, z, radius, height = 70, id = 'building') {
    return { id, x, z, radius, height };
}

const CONFIG_DEFAULT_BUILDINGS = [
    { x: -10, z: 12, w: 4, d: 4, h: 18 },
    { x: -5, z: 32, w: 3, d: 4, h: 22 },
    { x: -12, z: 48, w: 4, d: 3, h: 15 },
    { x: 25, z: 15, w: 4, d: 3, h: 16 },
    { x: 22, z: 38, w: 3, d: 4, h: 24 },
    { x: 28, z: 55, w: 4, d: 4, h: 20 },
    { x: 5, z: 16, w: 3, d: 3, h: 20 },
    { x: 12, z: 28, w: 4, d: 3, h: 26 },
    { x: 4, z: 42, w: 3, d: 3, h: 22 },
    { x: 13, z: 54, w: 4, d: 4, h: 19 }
];

function buildingBoxToObstacle(building, id) {
    const radius = Math.max(building.w, building.d) * 0.55 + 1.1;
    return makeObstacle(building.x, building.z, radius, building.h, id);
}

function generateObstacles(stage, rand) {
    const env = stage.environment || {};
    const count = Number(env.building_count || 0);
    if (count <= 0 || env.building_density === 'none') return [];

    const obstacles = [];
    const layout = env.building_layout || 'spaced';
    const spacing = env.building_density === 'full' ? 30 : (env.building_density === 'medium' ? 38 : 54);
    const baseRadius = env.building_density === 'full' ? 11 : (env.building_density === 'medium' ? 9 : 7);

    if (layout === 'config-default') {
        const source = CONFIG_DEFAULT_BUILDINGS.slice(0, count);
        source.forEach((building, index) => {
            obstacles.push(buildingBoxToObstacle(building, `b${index + 1}`));
        });
        return obstacles;
    }

    for (let i = 0; i < count; i++) {
        let x;
        let z;
        if (layout === 'alternating-corridor') {
            x = (i % 2 === 0 ? -1 : 1) * (18 + (i % 3) * 7);
            z = -70 + i * spacing;
        } else {
            x = (i % 2 === 0 ? -1 : 1) * pickRange(rand, 24, 54);
            z = -55 + i * spacing + pickRange(rand, -8, 8);
        }
        obstacles.push(makeObstacle(x, z, baseRadius + pickRange(rand, -1.5, 2.5), pickRange(rand, 45, 95), `b${i + 1}`));
    }
    return obstacles;
}

function nearestObstacle(state, obstacles) {
    let nearest = {
        distance: Infinity,
        forwardDistance: Infinity,
        side: 1,
        id: null,
        collisionRisk: 'low',
        riskPriority: 3
    };
    const forward = headingToVector(state.heading);
    for (const obstacle of obstacles) {
        if (state.altitude > obstacle.height + 8) continue;
        const dx = obstacle.x - state.x;
        const dz = obstacle.z - state.z;
        const centerDist = Math.hypot(dx, dz);
        const edgeDist = centerDist - obstacle.radius;
        const forwardDist = dx * forward.x + dz * forward.z - obstacle.radius;
        const lateral = dx * forward.z - dz * forward.x;
        const behind = forwardDist < -obstacle.radius;
        const collisionRisk = behind && edgeDist >= 8
            ? 'low'
            : (edgeDist < 12 || (forwardDist > 0 && forwardDist < 24 && Math.abs(lateral) < obstacle.radius + 12)
                ? 'high'
                : (edgeDist < 26 || (forwardDist > 0 && forwardDist < 46 && Math.abs(lateral) < obstacle.radius + 18) ? 'medium' : 'low'));
        const riskPriority = collisionRisk === 'high' ? 0 : (collisionRisk === 'medium' ? 1 : 2);
        if (riskPriority < nearest.riskPriority || (riskPriority === nearest.riskPriority && edgeDist < nearest.distance)) {
            nearest = {
                distance: edgeDist,
                forwardDistance: forwardDist > -obstacle.radius ? forwardDist : Infinity,
                side: lateral >= 0 ? -1 : 1,
                id: obstacle.id,
                collisionRisk,
                riskPriority
            };
        }
    }
    return nearest;
}

function cloneProbeState(state) {
    return {
        ...state,
        hits: { ...(state.hits || {}) },
        stallDurations: [...(state.stallDurations || [])]
    };
}

function distancePointToSegment(px, pz, ax, az, bx, bz) {
    const vx = bx - ax;
    const vz = bz - az;
    const wx = px - ax;
    const wz = pz - az;
    const lenSq = vx * vx + vz * vz;
    if (lenSq <= 0.000001) return Math.hypot(px - ax, pz - az);
    const t = clamp((wx * vx + wz * vz) / lenSq, 0, 1);
    const cx = ax + vx * t;
    const cz = az + vz * t;
    return Math.hypot(px - cx, pz - cz);
}

function scoreUrbanAction(state, action, params, obstacles, cover = {}) {
    const sim = cloneProbeState(state);
    sim._obstacles = obstacles;
    let minClearance = Infinity;
    let hit = false;
    for (let i = 0; i < 3; i++) {
        const stepAction = i === 0
            ? action
            : {
                ...action,
                state: `${action.state}Continue`,
                joyX: clamp((action.joyX || 0) * 0.72, -0.78, 0.78),
                joyY: Math.max(action.joyY || 0, sim.altitude < 35 ? 0.24 : 0.1),
                fire: 'none'
            };
        applyAction(sim, stepAction, params, () => 1);
        const stepCover = nearestObstacle(sim, obstacles);
        minClearance = Math.min(minClearance, stepCover.distance);
        if (checkCrash(sim, obstacles)) hit = true;
    }
    const finalCover = nearestObstacle(sim, obstacles);
    let score =
        minClearance * 4 +
        finalCover.distance * 2 +
        sim.altitude * 0.5 +
        sim.ap * 0.12 -
        (hit ? 1000 : 0) -
        (sim.stalled ? 120 : 0) -
        (finalCover.collisionRisk === 'high' ? 140 : finalCover.collisionRisk === 'medium' ? 45 : 0);
    if (!hit) score += 80;
    if (finalCover.distance >= 12) score += finalCover.distance * 2;
    if (action.state === 'urbanPreemptiveAvoid' || action.state === 'urbanRouteEscape') score += 28;
    if (cover.collisionRisk === 'medium' && (action.state === 'urbanPreemptiveAvoid' || action.state === 'urbanRouteEscape')) score += 32;
    if (cover.collisionRisk === 'high') {
        if (action.state === 'obstacleEmergencyEscape' || action.state === 'obstacleEnergyClimb') score += 120;
        if (action.state === 'urbanClimbingTurn' && state.altitude < 50) score += 24;
        if (action.state === 'urbanPreemptiveAvoid' || action.state === 'urbanRouteEscape') score -= 110;
        score += Math.abs(action.joyX || 0) * 35;
    } else if (cover.collisionRisk === 'medium') {
        if (action.state === 'obstacleEmergencyEscape') {
            score += cover.distance < 22 || cover.forwardDistance < 30 ? 18 : -95;
        }
    }
    if (cover.distance < 14 || cover.forwardDistance < 18) {
        if (action.state === 'obstacleEmergencyEscape' || action.state === 'obstacleEnergyClimb') score += 70;
        if (action.state === 'urbanPreemptiveAvoid') score -= 55;
    }
    if (action.state === 'urbanBrakeTurn') {
        score += 16;
        if (cover.collisionRisk !== 'low') score -= 75;
        if (minClearance < 10) score -= 45;
        if (sim.ap < 72) score -= 40;
    }
    if (action.state === 'obstacleClimbGate') {
        if (!shouldAllowUrbanClimb(state.altitude, cover, obstacles.length >= 8, params)) score -= 130;
        else if (cover.collisionRisk === 'medium') score -= 35;
    }
    return { action, score };
}

function getCombatAltitudeProfile(altitude, params) {
    const bandMin = Number(params.combatBandMin || 35);
    const bandMax = Number(params.combatBandMax || 92);
    const bandHard = Number(params.combatBandHardMax || 108);
    const alt = Number(altitude || 0);
    const excess = Math.max(0, alt - bandMax);
    return {
        bandMin,
        bandMax,
        bandHard,
        excess,
        needsLevelOut: alt >= bandHard || alt >= bandMax + 2,
        needsSoftCap: alt >= bandMax - 2,
        levelOutJoyY: alt >= bandHard ? -0.42 : (alt >= bandMax + 10 ? -0.32 : -0.22)
    };
}

function interceptJoyY(state, params) {
    const profile = getCombatAltitudeProfile(state.altitude, params);
    if (state.altitude < 30) return 0.16;
    if (state.altitude < profile.bandMin) return 0.1;
    if (state.altitude > profile.bandHard) return -0.3;
    if (state.altitude > profile.bandMax + 4) return -0.2;
    if (state.altitude > profile.bandMax) return -0.12;
    return 0;
}

function shouldAllowUrbanClimb(altitude, cover, denseObstacles, params = {}) {
    const profile = getCombatAltitudeProfile(altitude, params);
    const alt = Number(altitude || 0);
    if (cover.collisionRisk === 'high') return true;
    if (alt < profile.bandMin + 4) return true;
    if (alt < profile.bandMin + 14 && cover.collisionRisk === 'medium' && alt < 52) return true;
    return false;
}

function adjustActionForCombatBand(action, state, cover, params) {
    if (!action || typeof action.joyY !== 'number') return action;
    const profile = getCombatAltitudeProfile(state.altitude, params);
    const climbExempt = new Set([
        'emergencyPullUp',
        'groundAvoid',
        'obstacleEmergencyEscape',
        'obstacleEnergyClimb',
        'altitudeBandLevelOut'
    ]);
    if (climbExempt.has(action.state)) return action;
    if (state.altitude < profile.bandMin && action.joyY > 0) return action;
    if (cover.collisionRisk === 'high' && state.altitude < profile.bandMax + 12) return action;
    if (profile.needsLevelOut && action.joyY > 0) {
        action.joyY = Math.min(action.joyY, profile.levelOutJoyY);
    } else if (profile.needsSoftCap && action.joyY > 0.08) {
        action.joyY = clamp(action.joyY * 0.15, -0.22, 0.06);
    } else if (state.altitude > profile.bandMax && action.joyY > 0) {
        action.joyY = Math.min(action.joyY, -0.08);
    }
    return action;
}

function planUrbanAction(state, params, obstacles, cover, preferredSide) {
    const lowAltitude = state.altitude < 30;
    const lowEnergy = state.ap < params.lowAp + 4;
    const denseObstacles = obstacles.length >= 8;
    const mediumUrban = obstacles.length >= 6;
    const bandMin = Number(params.combatBandMin || 35);
    const inBand = state.altitude >= bandMin + 4;
    const belowBand = denseObstacles && state.altitude < bandMin + 8;
    const sideJoyY = lowAltitude ? 0.42 : (belowBand ? 0.24 : (inBand ? 0.04 : 0.16));
    const preemptJoyY = lowAltitude ? 0.34 : (belowBand ? 0.16 : (inBand ? 0.02 : 0.1));
    const tightForward = cover.forwardDistance < 38;
    const sideOrder = [preferredSide || cover.side || 1, -(preferredSide || cover.side || 1)];
    const candidates = [];
    for (const side of sideOrder) {
        candidates.push({
            state: lowEnergy ? 'obstacleEnergyClimb' : 'obstacleEmergencyEscape',
            throttle: state.heat > 78 ? 4 : 5,
            joyX: clamp(side * (lowEnergy ? 0.42 : (cover.collisionRisk === 'high' ? 0.78 : 0.52)), -1, 1),
            joyY: lowAltitude ? 0.7 : (lowEnergy ? 0.34 : (cover.collisionRisk === 'high' ? 0.48 : 0.3)),
            fire: 'none'
        });
        candidates.push({
            state: 'urbanRouteEscape',
            throttle: state.heat > 78 ? 3 : 4,
            joyX: clamp(side * (tightForward ? 0.72 : 0.66), -0.82, 0.82),
            joyY: sideJoyY,
            fire: 'none'
        });
        candidates.push({
            state: 'urbanPreemptiveAvoid',
            throttle: state.heat > 78 ? 3 : 4,
            joyX: clamp(side * (tightForward ? 0.68 : 0.58), -0.72, 0.72),
            joyY: preemptJoyY,
            fire: 'none'
        });
        if (shouldAllowUrbanClimb(state.altitude, cover, denseObstacles, params)) {
            candidates.push({
                state: 'urbanClimbingTurn',
                throttle: state.heat > 78 ? 4 : 5,
                joyX: clamp(side * (denseObstacles ? 0.34 : 0.46), -0.58, 0.58),
                joyY: lowAltitude ? 0.68 : (denseObstacles ? 0.56 : 0.42),
                fire: 'none'
            });
        }
        const brakeTurnAllowed =
            !denseObstacles &&
            !mediumUrban &&
            !lowEnergy &&
            cover.collisionRisk === 'low' &&
            state.ap >= 88 &&
            state.altitude >= 26 &&
            cover.distance >= 18 &&
            (state.turn - state.lastBrakeTurn) > 3;
        if (brakeTurnAllowed) {
            candidates.push({
                state: 'urbanBrakeTurn',
                throttle: state.heat > 74 ? 2 : 3,
                joyX: clamp(side * 0.88, -1, 1),
                joyY: state.altitude < 32 ? 0.16 : 0.04,
                fire: 'none'
            });
        }
    }
    if (shouldAllowUrbanClimb(state.altitude, cover, denseObstacles, params) && (lowAltitude || cover.collisionRisk === 'high')) {
        candidates.push({
            state: 'obstacleClimbGate',
            throttle: state.heat > 78 ? 4 : 5,
            joyX: 0,
            joyY: lowAltitude ? 0.72 : 0.54,
            fire: 'none'
        });
    }

    const ranked = candidates
        .map((action) => {
            adjustActionForCombatBand(action, state, cover, params);
            return scoreUrbanAction(state, action, params, obstacles, cover);
        })
        .sort((a, b) => b.score - a.score);
    const best = ranked[0];
    if (best && best.action.state === 'urbanBrakeTurn') state.lastBrakeTurn = state.turn;
    return best.action;
}

function chooseAvoidSideByClearance(state, params, obstacles, defaultSide) {
    if (!obstacles || obstacles.length === 0) return defaultSide || 1;
    let best = { side: defaultSide || 1, score: -Infinity };
    for (const side of [-1, 1]) {
        const sim = cloneProbeState(state);
        sim._obstacles = obstacles;
        let minClearance = Infinity;
        let hit = false;
        for (let i = 0; i < 3; i++) {
            applyAction(sim, {
                state: 'avoidSideProbe',
                throttle: sim.heat > 78 ? 3 : 4,
                joyX: side * (i === 0 ? 0.74 : 0.58),
                joyY: sim.altitude < 30 ? 0.34 : 0.12,
                fire: 'none'
            }, params, () => 1);
            const cover = nearestObstacle(sim, obstacles);
            minClearance = Math.min(minClearance, cover.distance);
            if (checkCrash(sim, obstacles)) hit = true;
        }
        const finalCover = nearestObstacle(sim, obstacles);
        const score =
            minClearance * 2.5 +
            finalCover.distance +
            sim.ap * 0.08 -
            (hit ? 500 : 0);
        if (score > best.score) best = { side, score };
    }
    return best.side;
}

function initEpisode(stage, policyMode, rand, runIndex, episodeIndex) {
    const env = stage.environment || {};
    const urban = Number(env.building_count || 0) > 0;
    const corridorUrban = urban && env.building_layout === 'alternating-corridor';
    const fullMapUrban = urban && env.building_layout === 'config-default';
    const lightUrban = urban && env.building_layout === 'spaced';
    const lowStart = urban && (episodeIndex % 4 === 0);
    const groundRecovery = env.spawn_profile === 'ground-recovery';
    const offset = (runIndex % 2 === 0 ? -1 : 1) * pickRange(rand, 5, 18);
    const state = {
        x: fullMapUrban ? pickRange(rand, 7, 13) : (corridorUrban ? pickRange(rand, -8, 8) : (lightUrban ? pickRange(rand, -10, 10) : offset)),
        z: fullMapUrban ? pickRange(rand, -38, -24) : (-115 + pickRange(rand, -10, 8)),
        heading: fullMapUrban ? pickRange(rand, -0.08, 0.08) : (corridorUrban ? pickRange(rand, -0.06, 0.06) : pickRange(rand, -0.14, 0.14)),
        altitude: groundRecovery ? pickRange(rand, 3.5, 18) : (lowStart ? pickRange(rand, fullMapUrban ? 28 : (corridorUrban ? 26 : 22), fullMapUrban ? 40 : (corridorUrban ? 36 : 34)) : pickRange(rand, fullMapUrban ? 38 : 34, fullMapUrban ? 58 : 62)),
        pitch: groundRecovery ? pickRange(rand, -0.62, -0.18) : pickRange(rand, -0.08, 0.22),
        ap: Math.round(groundRecovery ? pickRange(rand, 82, 130) : (lowStart ? pickRange(rand, 72, 104) : pickRange(rand, 86, 124))),
        heat: pickRange(rand, 12, 50),
        hp: 100,
        enemyHp: 100,
        enemyX: fullMapUrban ? pickRange(rand, 7, 13) : pickRange(rand, -18, 18),
        enemyZ: fullMapUrban ? pickRange(rand, 62, 78) : (105 + pickRange(rand, -10, 18)),
        missiles: 4,
        turn: 1,
        stalled: false,
        stallStart: null,
        stallDurations: [],
        hits: { gun: 0, missile: 0 },
        crashReason: null,
        lastBrakeTurn: -99,
        avoidSide: 0,
        avoidUntil: -1,
        policyMode
    };
    if (groundRecovery) {
        state.heading = pickRange(rand, -0.3, 0.3);
        state.enemyX = pickRange(rand, -55, 55);
        state.enemyZ = pickRange(rand, 70, 150);
    }
    return state;
}

function decideAction(state, policyMode, params, obstacles) {
    const targetAngle = angleToTarget(state);
    const angleDeg = Math.abs(targetAngle) * 180 / Math.PI;
    const distance = distanceToEnemy(state);
    const cover = nearestObstacle(state, obstacles);
    const turnTowardTarget = clamp(targetAngle / (Math.PI / 2), -1, 1);
    const energyCritical = state.stalled || state.ap < params.energyCriticalAp;
    const energyLow = state.ap < params.lowAp;
    const groundRisk = state.altitude < 24 || (state.altitude < 42 && state.pitch < -0.1);
    const corridorUrban = obstacles.length >= 6 && obstacles.length < 8;
    const denseUrban = obstacles.length >= 8;
    const earlyDist = denseUrban ? 56 : (corridorUrban ? 48 : 42);
    const earlyForward = denseUrban ? 72 : (corridorUrban ? 64 : 56);
    const highEnergyEarlyAvoid =
        state.ap >= params.lowAp + 12 &&
        (cover.distance < earlyDist || cover.forwardDistance < earlyForward);
    const urbanPressure = cover.collisionRisk === 'medium' || cover.collisionRisk === 'high' || highEnergyEarlyAvoid;
    const corridorCombatWindow =
        corridorUrban &&
        cover.collisionRisk === 'low' &&
        cover.distance > 34 &&
        !energyCritical &&
        !state.stalled;
    const committedAvoidSide = state.turn <= state.avoidUntil && state.avoidSide ? state.avoidSide : 0;
    const avoidSide = committedAvoidSide || chooseAvoidSideByClearance(state, params, obstacles, cover.side);

    if (groundRisk) {
        return {
            state: state.altitude < 12 ? 'emergencyPullUp' : 'groundAvoid',
            throttle: state.heat > 82 ? 4 : 5,
            joyX: 0,
            joyY: state.altitude < 18 ? 0.92 : (state.altitude < 28 ? 0.72 : 0.56),
            fire: 'none'
        };
    }

    const altitudeBand = getCombatAltitudeProfile(state.altitude, params);
    const openSky = obstacles.length === 0;
    const sparseUrban = obstacles.length > 0 && obstacles.length < 8;
    if (
        (altitudeBand.needsLevelOut || ((openSky || sparseUrban) && state.altitude > altitudeBand.bandMax + 1)) &&
        cover.collisionRisk !== 'high'
    ) {
        return {
            state: 'altitudeBandLevelOut',
            throttle: state.heat > 78 ? 3 : 4,
            joyX: clamp(turnTowardTarget * 0.18, -0.32, 0.32),
            joyY: altitudeBand.levelOutJoyY,
            fire: 'none'
        };
    }

    if (urbanPressure && !committedAvoidSide) {
        state.avoidSide = avoidSide;
        state.avoidUntil = state.turn + (cover.collisionRisk === 'high' ? 6 : (denseUrban ? 5 : 4));
    }

    if (cover.collisionRisk === 'high') {
        const planned = planUrbanAction(state, params, obstacles, cover, avoidSide);
        state.avoidSide = planned.joyX >= 0 ? 1 : -1;
        state.avoidUntil = Math.max(state.avoidUntil, state.turn + 5);
        if (
            planned.state !== 'obstacleEmergencyEscape' &&
            planned.state !== 'obstacleEnergyClimb' &&
            (cover.distance < 18 || cover.forwardDistance < 16)
        ) {
            return {
                state: 'obstacleEmergencyEscape',
                throttle: state.heat > 78 ? 4 : 5,
                joyX: clamp(avoidSide * 0.76, -1, 1),
                joyY: state.altitude < 30 ? 0.62 : 0.44,
                fire: 'none'
            };
        }
        return planned;
    }

    if (state.stalled || (state.pitch > params.stallPitchThreshold && state.ap < params.lowAp)) {
        if (denseUrban && urbanPressure) {
            const planned = planUrbanAction(state, params, obstacles, cover, avoidSide);
            planned.joyY = Math.max(planned.joyY || 0, state.altitude < 32 ? 0.28 : (state.altitude < 42 ? 0.12 : 0));
            planned.throttle = Math.max(planned.throttle || 4, 4);
            state.avoidSide = planned.joyX >= 0 ? 1 : -1;
            state.avoidUntil = Math.max(state.avoidUntil, state.turn + 4);
            return planned;
        }
        return { state: 'stallBreakout', throttle: 5, joyX: 0, joyY: state.altitude > 34 ? -0.38 : -0.12, fire: 'none' };
    }

    if (energyCritical && !urbanPressure) {
        return { state: 'energyRecover', throttle: 5, joyX: 0.04, joyY: params.recoverPitchBias, fire: 'none' };
    }

    const brakeTurnAllowed =
        urbanPressure &&
        policyMode === 'hybrid' &&
        obstacles.length < 6 &&
        cover.collisionRisk === 'low' &&
        !energyLow &&
        state.ap >= 88 &&
        state.altitude >= 28 &&
        cover.distance >= 20 &&
        (state.turn - state.lastBrakeTurn) > 3;
    if (brakeTurnAllowed) {
        state.lastBrakeTurn = state.turn;
        return {
            state: 'urbanBrakeTurn',
            throttle: state.heat > 74 ? 2 : 3,
            joyX: clamp(avoidSide * 0.88, -1, 1),
            joyY: state.altitude < 32 ? 0.16 : 0.04,
            fire: 'none'
        };
    }

    if (corridorCombatWindow) {
        if (distance < params.gunRange && angleDeg < params.gunAngle) {
            return { state: 'gunAttack', throttle: 3, joyX: turnTowardTarget * 0.28, joyY: interceptJoyY(state, params), fire: 'gun' };
        }
        if (distance > params.missileMinRange && distance < params.missileMaxRange && angleDeg < params.missileAngle && state.missiles > 0) {
            return { state: 'missileAttack', throttle: 3, joyX: turnTowardTarget * 0.22, joyY: interceptJoyY(state, params), fire: 'missile' };
        }
        const aggression = policyMode === 'hybrid' ? params.hybridAggression : 0.28;
        const missileReady =
            state.missiles > 0 &&
            distance > params.missileMinRange &&
            distance < params.missileMaxRange &&
            angleDeg < params.missileAngle * (policyMode === 'hybrid' ? 1.15 : 1.08);
        const gunReady = distance < params.gunRange * 1.08 && angleDeg < params.gunAngle * 1.1;
        return {
            state: 'corridorCombatIntercept',
            throttle: 3,
            joyX: clamp(turnTowardTarget * (0.5 + aggression * 0.24), -0.84, 0.84),
            joyY: interceptJoyY(state, params),
            fire: missileReady ? 'missile' : (gunReady ? 'gun' : 'none')
        };
    }

    if (urbanPressure) {
        const planned = planUrbanAction(state, params, obstacles, cover, avoidSide);
        if (cover.collisionRisk === 'low' && distance < params.gunRange && angleDeg < params.gunAngle) {
            planned.fire = 'gun';
        } else if (
            cover.collisionRisk === 'low' &&
            state.missiles > 0 &&
            distance > params.missileMinRange &&
            distance < params.missileMaxRange &&
            angleDeg < params.missileAngle
        ) {
            planned.fire = 'missile';
        }
        state.avoidSide = planned.joyX >= 0 ? 1 : -1;
        state.avoidUntil = Math.max(state.avoidUntil, state.turn + (cover.collisionRisk === 'medium' ? 4 : 3));
        return planned;
    }

    if (distance < params.gunRange && angleDeg < params.gunAngle) {
        return { state: 'gunAttack', throttle: 3, joyX: turnTowardTarget * 0.28, joyY: interceptJoyY(state, params), fire: 'gun' };
    }

    if (distance > params.missileMinRange && distance < params.missileMaxRange && angleDeg < params.missileAngle && state.missiles > 0) {
        return { state: 'missileAttack', throttle: 3, joyX: turnTowardTarget * 0.22, joyY: interceptJoyY(state, params), fire: 'missile' };
    }

    if (policyMode === 'hybrid') {
        const aggression = state.ap > params.lowAp ? params.hybridAggression : 0.2;
        const inGunWindow = distance < params.gunRange * 1.05 && angleDeg < params.gunAngle * 1.08;
        const inMissileWindow =
            state.missiles > 0 &&
            distance > params.missileMinRange &&
            distance < params.missileMaxRange &&
            angleDeg < params.missileAngle * 1.05;
        return {
            state: 'hybridIntercept',
            throttle: state.heat > 80 ? 3 : 4,
            joyX: clamp(turnTowardTarget * (0.38 + aggression * 0.3), -0.72, 0.72),
            joyY: interceptJoyY(state, params),
            fire: inGunWindow ? 'gun' : (inMissileWindow ? 'missile' : 'none')
        };
    }

    return {
        state: 'heuristicIntercept',
        throttle: state.heat > 80 ? 3 : 4,
        joyX: clamp(turnTowardTarget * 0.42, -0.62, 0.62),
        joyY: interceptJoyY(state, params),
        fire: (distance < params.gunRange * 1.02 && angleDeg < params.gunAngle * 1.05) ? 'gun' : 'none'
    };
}

function applyAction(state, action, params, rand) {
    const cover = nearestObstacle(state, state._obstacles || []);
    adjustActionForCombatBand(action, state, cover, params);

    state.prevX = state.x;
    state.prevZ = state.z;
    state.prevAltitude = state.altitude;

    const throttle = clamp(Math.round(action.throttle || 3), 1, 5);
    const accel = [0, -5.4, -1.8, 1.2, 4.4, 7.4][throttle];
    const turnLoad = Math.abs(action.joyX || 0) * 7.8 + Math.max(0, action.joyY || 0) * params.climbPenalty;
    const stallPenalty = state.stalled ? 7.8 : 0;

    state.ap = clamp(state.ap + accel - turnLoad - stallPenalty, 18, 145);
    if (action.state === 'stallBreakout') {
        state.ap = clamp(state.ap + params.stallRecoverBonus, 18, 145);
        state.pitch = clamp(state.pitch - 0.3, -0.72, 0.72);
    } else {
        state.pitch = clamp(state.pitch + (action.joyY || 0) * 0.26 - (throttle <= 2 ? 0.05 : 0), -0.72, 0.72);
    }

    const turnThrottleBonus = throttle <= 3 ? 1.38 : 1;
    const turnRate = (0.045 + params.interceptTurnGain * 0.055) * turnThrottleBonus * (state.stalled ? 0.32 : 1) * clamp(state.ap / 92, 0.42, 1.35);
    state.heading = normalizeAngle(state.heading + (action.joyX || 0) * turnRate);

    const speedStep = clamp(state.ap / 11, 2.2, 13.5);
    const forward = headingToVector(state.heading);
    state.x += forward.x * speedStep;
    state.z += forward.z * speedStep;
    state.altitude = clamp(state.altitude + state.pitch * 2.8 + (state.ap - 82) * 0.018 - (state.stalled ? 2.2 : 0.18), 0, 180);
    const bandMax = Number(params.combatBandMax || 92);
    if (state.altitude > bandMax && (action.joyY || 0) <= 0.06) {
        state.altitude = clamp(state.altitude - Math.min(2.4, (state.altitude - bandMax) * 0.05), 0, 180);
    }
    state.heat = clamp(state.heat + (throttle === 5 ? 10 : throttle === 4 ? 3 : throttle <= 2 ? -8 : -3), 0, 140);

    const wasStalled = state.stalled;
    state.stalled = state.ap < 43 || (state.pitch > 0.42 && state.ap < 58);
    if (!wasStalled && state.stalled) state.stallStart = state.turn;
    if (wasStalled && !state.stalled && state.stallStart !== null) {
        state.stallDurations.push(state.turn - state.stallStart + 1);
        state.stallStart = null;
    }

    const distance = distanceToEnemy(state);
    const angleDeg = Math.abs(angleToTarget(state)) * 180 / Math.PI;
    const corridorStage = (state._obstacles || []).length >= 6 && (state._obstacles || []).length < 8;
    const combatFocus = corridorStage && ['gunAttack', 'missileAttack', 'corridorCombatIntercept', 'hybridIntercept', 'heuristicIntercept'].includes(action.state);
    if (action.fire === 'gun') {
        const chance = clamp((params.gunRange - distance) / params.gunRange + (params.gunAngle - angleDeg) / params.gunAngle, -0.15, 0.9);
        const hitScale = combatFocus ? 0.38 : 0.32;
        if (rand() < chance * hitScale) {
            state.enemyHp -= Math.round(pickRange(rand, 9, 16));
            state.hits.gun += 1;
        }
    } else if (action.fire === 'missile' && state.missiles > 0) {
        state.missiles -= 1;
        const chance = clamp((params.missileMaxRange - distance) / params.missileMaxRange + (params.missileAngle - angleDeg) / params.missileAngle, -0.2, 0.84);
        const hitScale = combatFocus ? 0.5 : 0.44;
        if (rand() < chance * hitScale) {
            state.enemyHp -= Math.round(pickRange(rand, 20, 36));
            state.hits.missile += 1;
        }
    }

    const incoming = clamp((92 - distance) / 92 + (28 - angleDeg) / 28 + (state.stalled ? 0.3 : 0), -0.2, 0.9);
    if (rand() < incoming * 0.1) state.hp -= Math.round(pickRange(rand, 4, 12));
}

function checkCrash(state, obstacles) {
    if (state.altitude <= 0) return 'ground-crash';
    const prevX = typeof state.prevX === 'number' ? state.prevX : state.x;
    const prevZ = typeof state.prevZ === 'number' ? state.prevZ : state.z;
    const prevAltitude = typeof state.prevAltitude === 'number' ? state.prevAltitude : state.altitude;
    for (const obstacle of obstacles) {
        if (Math.min(prevAltitude, state.altitude) > obstacle.height) continue;
        const dist = Math.hypot(state.x - obstacle.x, state.z - obstacle.z);
        const pathDist = distancePointToSegment(obstacle.x, obstacle.z, prevX, prevZ, state.x, state.z);
        if (pathDist <= obstacle.radius) return `building-collision:${obstacle.id}`;
        if (dist <= obstacle.radius) return `building-collision:${obstacle.id}`;
    }
    return null;
}

function runEpisode(stage, policyMode, params, maxTurns, seed, runIndex, episodeIndex) {
    const rand = mulberry32(seed);
    const obstacles = generateObstacles(stage, rand);
    const state = initEpisode(stage, policyMode, rand, runIndex, episodeIndex);
    state._obstacles = obstacles;
    const trace = [];
    let crash = false;
    let crashReason = null;
    let minObstacleDistance = Infinity;
    let minAltitude = state.altitude;
    let maxAltitude = state.altitude;
    let lowAltitudeTurns = 0;
    let highAltitudeTurns = 0;
    const bandMax = params.combatBandMax || 92;

    for (let turn = 1; turn <= maxTurns; turn++) {
        state.turn = turn;
        const cover = nearestObstacle(state, obstacles);
        minObstacleDistance = Math.min(minObstacleDistance, cover.distance);
        minAltitude = Math.min(minAltitude, state.altitude);
        maxAltitude = Math.max(maxAltitude, state.altitude);
        const highBeforeAction = state.altitude > bandMax;
        const lowBeforeAction = state.altitude < 18;
        const action = decideAction(state, policyMode, params, obstacles);
        if (trace.length < 12 || cover.collisionRisk !== 'low' || action.state.includes('urban') || action.state.includes('obstacle')) {
            trace.push({
                turn,
                state: action.state,
                ap: Number(state.ap.toFixed(1)),
                alt: Number(state.altitude.toFixed(1)),
                cover: Number((Number.isFinite(cover.distance) ? cover.distance : -1).toFixed(1)),
                risk: cover.collisionRisk
            });
        }
        applyAction(state, action, params, rand);
        minAltitude = Math.min(minAltitude, state.altitude);
        maxAltitude = Math.max(maxAltitude, state.altitude);
        if (highBeforeAction || state.altitude > bandMax) highAltitudeTurns += 1;
        if (lowBeforeAction || state.altitude < 18) lowAltitudeTurns += 1;
        crashReason = checkCrash(state, obstacles);
        if (crashReason) {
            crash = true;
            state.hp = 0;
            state.crashReason = crashReason;
            break;
        }
        if (state.hp <= 0 || state.enemyHp <= 0) break;
    }

    if (state.stalled && state.stallStart !== null) {
        state.stallDurations.push(state.turn - state.stallStart + 1);
    }

    return {
        stageId: stage.id,
        policyMode,
        runIndex,
        episodeIndex,
        win: state.enemyHp <= 0 && state.hp > 0,
        survive: state.hp > 0,
        crash,
        crashReason,
        hpLeft: clamp(state.hp, 0, 100),
        enemyHpLeft: clamp(state.enemyHp, 0, 100),
        turns: state.turn,
        stallEvents: state.stallDurations.length,
        avgStallDuration: state.stallDurations.length
            ? state.stallDurations.reduce((a, b) => a + b, 0) / state.stallDurations.length
            : 0,
        gunHits: state.hits.gun,
        missileHits: state.hits.missile,
        minAltitude: Number(minAltitude.toFixed(1)),
        maxAltitude: Number(maxAltitude.toFixed(1)),
        lowAltitudeTurns,
        highAltitudeTurns,
        minObstacleDistance: Number((Number.isFinite(minObstacleDistance) ? minObstacleDistance : -1).toFixed(1)),
        trace
    };
}

function aggregateEpisodes(episodes) {
    const sum = (key) => episodes.reduce((acc, item) => acc + (item[key] || 0), 0);
    const avg = (key) => episodes.length ? sum(key) / episodes.length : 0;
    return {
        episodes: episodes.length,
        winRate: Number((sum('win') / episodes.length).toFixed(4)),
        surviveRate: Number((sum('survive') / episodes.length).toFixed(4)),
        crashRate: Number((sum('crash') / episodes.length).toFixed(4)),
        stallEventsPerEpisode: Number(avg('stallEvents').toFixed(3)),
        avgStallRecoveryTurns: Number(avg('avgStallDuration').toFixed(3)),
        avgHitsGun: Number(avg('gunHits').toFixed(3)),
        avgHitsMissile: Number(avg('missileHits').toFixed(3)),
        avgHpLeft: Number(avg('hpLeft').toFixed(2)),
        avgEnemyHpLeft: Number(avg('enemyHpLeft').toFixed(2)),
        avgTurns: Number(avg('turns').toFixed(2)),
        minAltitude: Number(Math.min(...episodes.map((item) => item.minAltitude)).toFixed(1)),
        maxAltitude: Number(Math.max(...episodes.map((item) => item.maxAltitude)).toFixed(1)),
        avgLowAltitudeTurns: Number(avg('lowAltitudeTurns').toFixed(2)),
        avgHighAltitudeTurns: Number(avg('highAltitudeTurns').toFixed(2)),
        buildingCollisionRate: Number((episodes.filter((item) => String(item.crashReason || '').startsWith('building-collision')).length / episodes.length).toFixed(4))
    };
}

function gatesForStage(curriculum, stage) {
    return {
        ...(curriculum.pass_gates || {}),
        ...(stage.pass_overrides || {})
    };
}

function evaluateGates(metrics, gates) {
    const checks = [
        ['crash_rate_max', 'crashRate', '<='],
        ['stall_events_per_episode_max', 'stallEventsPerEpisode', '<='],
        ['avg_stall_recovery_turns_max', 'avgStallRecoveryTurns', '<='],
        ['min_altitude_min', 'minAltitude', '>='],
        ['avg_low_altitude_turns_max', 'avgLowAltitudeTurns', '<='],
        ['max_altitude_max', 'maxAltitude', '<='],
        ['avg_high_altitude_turns_max', 'avgHighAltitudeTurns', '<='],
        ['avg_enemy_hp_left_max', 'avgEnemyHpLeft', '<='],
        ['avg_turns_max', 'avgTurns', '<='],
        ['win_rate_min', 'winRate', '>=']
    ];
    const failed = [];
    for (const [gateKey, metricKey] of checks) {
        if (typeof gates[gateKey] !== 'number') continue;
        const op = checks.find((item) => item[0] === gateKey)?.[2] || '<=';
        const failedCheck = op === '>='
            ? metrics[metricKey] < gates[gateKey]
            : metrics[metricKey] > gates[gateKey];
        if (failedCheck) {
            failed.push({
                gate: gateKey,
                metric: metricKey,
                actual: metrics[metricKey],
                limit: gates[gateKey]
            });
        }
    }
    return failed;
}

function safetyGateFailures(failedGates) {
    const combatMetrics = new Set(['avgEnemyHpLeft', 'winRate', 'avgTurns']);
    return failedGates.filter((item) => !combatMetrics.has(item.metric));
}

function worstEpisodes(episodes, limit = 5) {
    return [...episodes]
        .sort((a, b) => {
            const scoreA = (a.crash ? 1000 : 0) + a.stallEvents * 80 + (100 - a.hpLeft) + Math.max(0, 40 - a.minObstacleDistance);
            const scoreB = (b.crash ? 1000 : 0) + b.stallEvents * 80 + (100 - b.hpLeft) + Math.max(0, 40 - b.minObstacleDistance);
            return scoreB - scoreA;
        })
        .slice(0, limit);
}

function ensureDir(filePath) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

function main() {
    const args = parseArgs(process.argv);
    const curriculum = loadJson(CURRICULUM_FILE);
    const tuning = loadTuningParams();
    const runs = args.runs || curriculum.baseline.runs_per_stage || 3;
    const episodesPerRun = args.episodes || curriculum.baseline.episodes_per_run || 40;
    const maxTurns = args.turns || curriculum.baseline.max_turns || 80;
    const policyModes = curriculum.baseline.policy_modes || ['heuristic', 'hybrid'];
    const stages = curriculum.stages.filter((stage) => args.stage === 'all' || stage.id === args.stage);

    if (stages.length === 0) {
        console.error(`Unknown stage: ${args.stage}`);
        console.error(`Supported stages: all, ${curriculum.stages.map((stage) => stage.id).join(', ')}`);
        process.exit(1);
    }

    const stageReports = [];
    for (let stageIndex = 0; stageIndex < stages.length; stageIndex++) {
        const stage = stages[stageIndex];
        const gates = gatesForStage(curriculum, stage);
        const policyReports = {};
        for (const policyMode of policyModes) {
            const episodes = [];
            for (let runIndex = 0; runIndex < runs; runIndex++) {
                for (let episodeIndex = 0; episodeIndex < episodesPerRun; episodeIndex++) {
                    const seed = args.seed + stageIndex * 100000 + runIndex * 1000 + episodeIndex * 17 + (policyMode === 'hybrid' ? 503 : 0);
                    episodes.push(runEpisode(stage, policyMode, tuning.params, maxTurns, seed, runIndex, episodeIndex));
                }
            }
            const metrics = aggregateEpisodes(episodes);
            const failedGates = evaluateGates(metrics, gates);
            const failedSafetyGates = safetyGateFailures(failedGates);
            policyReports[policyMode] = {
                metrics,
                passed: failedGates.length === 0,
                safetyPassed: failedSafetyGates.length === 0,
                failedGates,
                failedSafetyGates,
                worstEpisodes: worstEpisodes(episodes)
            };
        }
        stageReports.push({
            id: stage.id,
            name: stage.name,
            environment: stage.environment,
            gates,
            policies: policyReports,
            passed: Object.values(policyReports).every((report) => report.passed),
            safetyPassed: Object.values(policyReports).every((report) => report.safetyPassed)
        });
    }

    const report = {
        generatedAt: new Date().toISOString(),
        config: {
            seed: args.seed,
            runs,
            episodesPerRun,
            maxTurns,
            stage: args.stage,
            policyModes
        },
        tuning: {
            source: tuning.source,
            params: tuning.params
        },
        passed: stageReports.every((stage) => stage.passed),
        safetyPassed: stageReports.every((stage) => stage.safetyPassed),
        stages: stageReports,
        notes: [
            'Fast deterministic regression surrogate; use for before/after AI checks.',
            'A pass here should be followed by in-game validation for full Three.js collision behavior.'
        ]
    };

    ensureDir(args.out);
    fs.writeFileSync(args.out, JSON.stringify(report, null, 2), 'utf8');

    console.log('AI regression finished');
    console.log(`Report: ${args.out}`);
    console.log(`Overall: ${report.passed ? 'PASS' : 'FAIL'}`);
    console.log(`Safety: ${report.safetyPassed ? 'PASS' : 'FAIL'}`);
    for (const stage of stageReports) {
        const parts = Object.entries(stage.policies).map(([policy, result]) => {
            const m = result.metrics;
            return `${policy} ${result.passed ? 'PASS' : 'FAIL'} safety=${result.safetyPassed ? 'PASS' : 'FAIL'} crash=${m.crashRate} stall=${m.stallEventsPerEpisode} win=${m.winRate} bldg=${m.buildingCollisionRate}`;
        });
        console.log(`${stage.id}: ${parts.join(' | ')}`);
    }

    if (!report.passed) process.exitCode = 1;
}

main();
