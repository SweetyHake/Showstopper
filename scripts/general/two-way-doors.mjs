import { emitGM, getCurrentSocketSenderId, registerRawHandler } from "../core/socket-manager.mjs";
const MODULE_ID = "showstopper";
const LEGACY_EMPYREA_ID = "empyrea-api";
export const BIDI_DOOR_FLAG = "bidirectionalDoor";
const DOOR_PEEK_FLAG = "doorPeek";
const TWO_WAY_NET_NS = "two-way-door";
const SUPPORTED_ANIM_TYPES = new Set(["swing", "slide"]);
let _registered = false;
let _wrappersInstalled = false;
export function setFlagDeletion(patch, scope, key) {
    const ForcedDeletion = foundry.data?.operators?.ForcedDeletion;
    if (ForcedDeletion) {
        patch[`flags.${scope}.${key}`] = new ForcedDeletion();
    }
    else {
        patch[`flags.${scope}.-=${key}`] = null;
    }
}
export function isBidirectionalDoor(wallOrDoc) {
    const doc = wallOrDoc?.document ?? wallOrDoc;
    if (!doc || Number(doc.door) <= 0)
        return false;
    const hasFlag = Boolean(doc.getFlag?.(MODULE_ID, BIDI_DOOR_FLAG) === true
        || doc.getFlag?.(LEGACY_EMPYREA_ID, BIDI_DOOR_FLAG) === true
        || doc.flags?.[MODULE_ID]?.[BIDI_DOOR_FLAG] === true
        || doc.flags?.[LEGACY_EMPYREA_ID]?.[BIDI_DOOR_FLAG] === true);
    if (!hasFlag)
        return false;
    const animType = String(doc.animation?.type || "swing").toLowerCase();
    if (!SUPPORTED_ANIM_TYPES.has(animType))
        return false;
    return Boolean(doc.animation?.texture);
}
export function getNormalizedWallDirection(doc) {
    return Number(doc?.animation?.direction) === -1 ? -1 : 1;
}
export function getServerWallDirection(doc) {
    const raw = doc?._source?.animation?.direction ?? doc?.animation?.direction;
    return Number(raw) === -1 ? -1 : 1;
}
function isStoragePileToken(token) {
    const doc = token?.documentName === 'Token' ? token : (token?.document ?? token);
    if (!doc)
        return false;
    const ipFlags = doc.flags?.["item-piles"]?.data;
    if (ipFlags && ipFlags.enabled) {
        const pileType = String(ipFlags.type || "").toLowerCase();
        return pileType !== "merchant";
    }
    const actorType = String(token?.actor?.type ?? doc.actor?.type ?? "").toLowerCase();
    return actorType === "loot";
}
function getTokenCenterForDoor(token, gs) {
    const tDoc = token.document;
    const wPx = (Number(tDoc.width) || 1) * gs;
    const hPx = (Number(tDoc.height) || 1) * gs;
    const dest = tDoc.movement?.destination;
    const x = Number.isFinite(dest?.x) ? dest.x : Number(tDoc.x);
    const y = Number.isFinite(dest?.y) ? dest.y : Number(tDoc.y);
    if (Number.isFinite(x) && Number.isFinite(y)) {
        return { x: x + wPx * 0.5, y: y + hPx * 0.5 };
    }
    return { x: Number(token.center?.x) || 0, y: Number(token.center?.y) || 0 };
}
function pickObserverPointForDoor(wall, event = null) {
    const c = wall?.document?.c;
    if (!Array.isArray(c) || c.length !== 4)
        return null;
    const mx = (Number(c[0]) + Number(c[2])) * 0.5;
    const my = (Number(c[1]) + Number(c[3])) * 0.5;
    const gs = Number(canvas?.grid?.size) || 100;
    const doorLevels = wall.document.levels;
    const hasDoorLevels = Boolean(doorLevels?.size);
    const pickNearest = (candidates) => {
        let bestPt = null;
        let bestDist = Infinity;
        for (let i = 0; i < candidates.length; i++) {
            const t = candidates[i];
            if (!t || t.destroyed || !t.document || isStoragePileToken(t))
                continue;
            if (hasDoorLevels && t.document.level && !doorLevels.has(t.document.level))
                continue;
            const pt = getTokenCenterForDoor(t, gs);
            const d = Math.hypot(pt.x - mx, pt.y - my);
            if (d < bestDist) {
                bestDist = d;
                bestPt = pt;
            }
        }
        return bestPt;
    };
    const controlled = canvas?.tokens?.controlled;
    if (controlled?.length) {
        const pt = pickNearest(controlled);
        if (pt)
            return pt;
    }
    if (!game.user?.isGM) {
        const owned = (canvas?.tokens?.placeables ?? []).filter((t) => t?.document && !t.document.hidden && t.isOwner);
        const pt = pickNearest(owned);
        if (pt)
            return pt;
    }
    const clientX = event?.nativeEvent?.clientX ?? event?.clientX;
    const clientY = event?.nativeEvent?.clientY ?? event?.clientY;
    if (Number.isFinite(clientX) && Number.isFinite(clientY) && typeof canvas?.canvasCoordinatesFromClient === "function") {
        try {
            const worldPt = canvas.canvasCoordinatesFromClient({ x: clientX, y: clientY });
            if (worldPt && Number.isFinite(worldPt.x) && Number.isFinite(worldPt.y)) {
                return worldPt;
            }
        }
        catch {
            // ignore
        }
    }
    return null;
}
/**
 * Determine which side of the door the observer sits on in Foundry's DoorMesh normal frame.
 * For DoorMesh.animateSwing: positive animation.direction (+1) rotates from A->B toward (-uy, ux).
 *   - Observer on +normal side (dot >= 0): sideSign = +1 -> toward = +1, away = -1.
 *   - Observer on -normal side (dot < 0):  sideSign = -1 -> toward = -1, away = +1.
 */
export function getDoorObserverSideSign(wall, event = null) {
    const c = wall?.document?.c;
    if (!Array.isArray(c) || c.length !== 4)
        return 1;
    const x1 = Number(c[0]);
    const y1 = Number(c[1]);
    const x2 = Number(c[2]);
    const y2 = Number(c[3]);
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len = Math.hypot(dx, dy);
    if (len < 1e-4)
        return 1;
    const nx = -dy / len;
    const ny = dx / len;
    const mx = (x1 + x2) * 0.5;
    const my = (y1 + y2) * 0.5;
    const pt = pickObserverPointForDoor(wall, event);
    if (!pt)
        return 1;
    const dot = (pt.x - mx) * nx + (pt.y - my) * ny;
    if (Math.abs(dot) < 1e-3)
        return 1;
    return dot >= 0 ? 1 : -1;
}
export function resolveTwoWayDoorDirection(wall, wantToward, event = null) {
    const sideSign = getDoorObserverSideSign(wall, event);
    return wantToward ? sideSign : (sideSign === 1 ? -1 : 1);
}
export function applyLocalDoorDirectionInstant(wall, doc, nextDir) {
    const dir = nextDir === -1 ? -1 : 1;
    // Never mutate doc._source.animation.direction here so server diff checks stay accurate
    if (doc?.animation)
        doc.animation.direction = dir;
    if (wall?.doorMeshes?.size && doc?.animation) {
        for (const mesh of wall.doorMeshes) {
            try {
                mesh.initialize(doc.animation);
            }
            catch {
                // ignore
            }
        }
    }
}
function resolveSceneWall(sceneId, wallId) {
    const scene = (sceneId && game.scenes?.get?.(sceneId))
        ?? ((!sceneId || canvas?.scene?.id === sceneId) ? canvas?.scene : null);
    return scene?.walls?.get?.(wallId) ?? null;
}
export async function applyBidirectionalDirectionOnServer(doc, desiredDir, { force = false } = {}) {
    if (!doc?.id)
        return;
    const dir = desiredDir === -1 ? -1 : 1;
    const curDir = getServerWallDirection(doc);
    if (!force && curDir === dir)
        return;
    if (game.user?.isGM) {
        try {
            await doc.update({ "animation.direction": dir }, { sound: false });
        }
        catch (err) {
            console.warn(`${MODULE_ID} | failed to update door direction:`, err);
        }
        return;
    }
    if (game.users?.some((u) => u.isGM && u.active)) {
        emitGM(TWO_WAY_NET_NS, {
            action: "setDirection",
            sceneId: doc.parent?.id ?? canvas?.scene?.id,
            wallId: doc.id,
            direction: dir,
            userId: game.user?.id
        });
    }
}
export async function openBidirectionalDoor(wall, doc, desiredDir, sound) {
    const dir = desiredDir === -1 ? -1 : 1;
    const curDir = getServerWallDirection(doc);
    const states = CONST.WALL_DOOR_STATES;
    const clearPeekFlag = doc.getFlag?.(MODULE_ID, DOOR_PEEK_FLAG) !== undefined;
    if (game.user?.isGM) {
        if (curDir !== dir) {
            // Update animation.direction BEFORE ds=OPEN so DoorMesh#initialize never skips animate(true)
            const prePatch = { "animation.direction": dir };
            if (clearPeekFlag)
                setFlagDeletion(prePatch, MODULE_ID, DOOR_PEEK_FLAG);
            await doc.update(prePatch, { sound: false });
        }
        else if (clearPeekFlag) {
            const openPatch = { ds: states.OPEN };
            setFlagDeletion(openPatch, MODULE_ID, DOOR_PEEK_FLAG);
            await doc.update(openPatch, { sound });
            return true;
        }
        await doc.update({ ds: states.OPEN }, { sound });
        return true;
    }
    if (curDir === dir) {
        return doc.update({ ds: states.OPEN }, { sound });
    }
    if (game.users?.some((u) => u.isGM && u.active)) {
        emitGM(TWO_WAY_NET_NS, {
            action: "openWithDirection",
            sceneId: doc.parent?.id ?? canvas?.scene?.id,
            wallId: doc.id,
            direction: dir,
            sound: Boolean(sound),
            userId: game.user?.id
        });
        return true;
    }
    return doc.update({ ds: states.OPEN }, { sound });
}
async function handleGMTwoWayDoorSocket(msg, senderId = null) {
    if (!msg || !game.user?.isGM)
        return;
    const activeGM = game.users?.activeGM;
    if (activeGM && activeGM.id !== game.user.id)
        return;
    const authSenderId = senderId ?? getCurrentSocketSenderId();
    if (!authSenderId)
        return;
    const sender = game.users?.get?.(authSenderId);
    if (!sender)
        return;
    const doc = resolveSceneWall(msg.sceneId, msg.wallId);
    if (!doc || !isBidirectionalDoor(doc))
        return;
    if (!sender.isGM) {
        if (game.paused)
            return;
        if (!sender.can?.("WALL_DOORS"))
            return;
        if (doc.ds === CONST.WALL_DOOR_STATES.LOCKED)
            return;
        if (doc.door === CONST.WALL_DOOR_TYPES.SECRET)
            return;
    }
    const dir = Number(msg.direction) === -1 ? -1 : 1;
    try {
        if (msg.action === "setDirection") {
            if (getServerWallDirection(doc) !== dir) {
                await doc.update({ "animation.direction": dir }, { sound: false });
            }
            return;
        }
        if (msg.action === "openWithDirection") {
            const states = CONST.WALL_DOOR_STATES;
            const clearPeek = doc.getFlag?.(MODULE_ID, DOOR_PEEK_FLAG) !== undefined;
            if (getServerWallDirection(doc) !== dir) {
                const pre = { "animation.direction": dir };
                if (clearPeek)
                    setFlagDeletion(pre, MODULE_ID, DOOR_PEEK_FLAG);
                await doc.update(pre, { sound: false });
            }
            else if (clearPeek) {
                const openPatch = { ds: states.OPEN };
                setFlagDeletion(openPatch, MODULE_ID, DOOR_PEEK_FLAG);
                await doc.update(openPatch, { sound: Boolean(msg.sound) });
                return;
            }
            await doc.update({ ds: states.OPEN }, { sound: Boolean(msg.sound) });
        }
    }
    catch (err) {
        console.warn(`${MODULE_ID} | GM socket two-way door command failed:`, err);
    }
}
function onRenderWallConfigOrPalette(app, element) {
    if (!element)
        return;
    const select = element.querySelector?.('select[name="animation.direction"]');
    if (!select)
        return;
    const bothLabel = game.i18n.localize("showstopper.TwoWayDoors.BothDirections");
    if (!select.querySelector('option[value="both"]')) {
        const opt = document.createElement("option");
        opt.value = "both";
        opt.textContent = bothLabel;
        select.appendChild(opt);
    }
    if (isBidirectionalDoor(app?.document)) {
        select.value = "both";
    }
}
function installWallConfigWrapper() {
    if (_wrappersInstalled)
        return;
    _wrappersInstalled = true;
    const WallConfigCls = foundry.applications?.sheets?.WallConfig;
    if (!WallConfigCls?.prototype?._prepareSubmitData || typeof libWrapper?.register !== "function")
        return;
    libWrapper.register(MODULE_ID, "foundry.applications.sheets.WallConfig.prototype._prepareSubmitData", function (wrapped, event, form, formData, updateData) {
        const dirEl = form?.elements?.["animation.direction"];
        const dirVal = dirEl ? String(dirEl.value ?? "") : "";
        const isBoth = dirVal === "both";
        const fallbackDir = getNormalizedWallDirection(this.document);
        if (isBoth && formData?.object) {
            if ("animation.direction" in formData.object) {
                formData.object["animation.direction"] = fallbackDir;
            }
            if (formData.object.animation && typeof formData.object.animation === "object") {
                formData.object.animation.direction = fallbackDir;
            }
        }
        const submitData = wrapped.call(this, event, form, formData, updateData);
        if (!submitData || typeof submitData !== "object")
            return submitData;
        if (submitData.door === CONST.WALL_DOOR_TYPES.NONE)
            return submitData;
        const setPropDeletion = (target, scope, key) => {
            const ForcedDeletion = foundry.data?.operators?.ForcedDeletion;
            if (ForcedDeletion) {
                foundry.utils.setProperty(target, `flags.${scope}.${key}`, new ForcedDeletion());
            }
            else {
                foundry.utils.setProperty(target, `flags.${scope}.-=${key}`, null);
            }
        };
        const hadLegacyFlag = Boolean(this.document?.getFlag?.(LEGACY_EMPYREA_ID, BIDI_DOOR_FLAG) !== undefined
            || this.document?.flags?.[LEGACY_EMPYREA_ID]?.[BIDI_DOOR_FLAG] !== undefined);
        if (isBoth) {
            submitData.animation = submitData.animation && typeof submitData.animation === "object"
                ? submitData.animation
                : {};
            if (submitData.animation.direction !== 1 && submitData.animation.direction !== -1) {
                submitData.animation.direction = fallbackDir;
            }
            foundry.utils.setProperty(submitData, `flags.${MODULE_ID}.${BIDI_DOOR_FLAG}`, true);
            if (hadLegacyFlag) {
                setPropDeletion(submitData, LEGACY_EMPYREA_ID, BIDI_DOOR_FLAG);
            }
        }
        else if (dirVal === "1" || dirVal === "-1") {
            const hadOwnFlag = Boolean(this.document?.getFlag?.(MODULE_ID, BIDI_DOOR_FLAG) !== undefined
                || this.document?.flags?.[MODULE_ID]?.[BIDI_DOOR_FLAG] !== undefined);
            if (hadOwnFlag) {
                setPropDeletion(submitData, MODULE_ID, BIDI_DOOR_FLAG);
            }
            if (hadLegacyFlag) {
                setPropDeletion(submitData, LEGACY_EMPYREA_ID, BIDI_DOOR_FLAG);
            }
        }
        return submitData;
    }, "WRAPPER");
}
export function registerTwoWayDoors() {
    if (_registered)
        return;
    _registered = true;
    Hooks.once("setup", () => {
        installWallConfigWrapper();
    });
    Hooks.on("renderWallConfig", onRenderWallConfigOrPalette);
    Hooks.on("renderWallPalette", onRenderWallConfigOrPalette);
    registerRawHandler(TWO_WAY_NET_NS, handleGMTwoWayDoorSocket);
}
