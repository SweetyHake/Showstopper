/**
 * Blood sticking to tiles (extracted verbatim from events.mjs): blood that
 * lands on a tile carries `tid` — the surface tile document ID — and follows
 * its movement/rotation; deleting a tile moves its blood into a stash, and
 * native CTRL+Z undo of tile deletion (keepId) restores it along with the tile.
 */
import { bloodEnabled } from './vitals.mjs';
import { elevOf, wallProfile, WALL_RADIUS_K } from './util.mjs';
const TILE_REVALIDATE_BATCH = 50; // stains per tick when recomputing wall profiles on large moved tiles
export class TileSticker {
    /** @param {() => import('./stains.mjs').BloodStore} getStore
     *  @param {() => import('./renderer.mjs').BloodRenderer} [getRenderer] */
    constructor(getStore, getRenderer = null) {
        this.getStore = getStore;
        this.getRenderer = getRenderer;
        this._timer = null; // debounce timer for tile-bound blood updates
        this._batchTimer = null; // single chunked wallProfile timer when moved tiles carry >50 stains
        this._pendingJobs = new Map(); // stainId → { tileId, steps: MoveDelta[] } unified queue across concurrent moves
        this._oldPos = new Map(); // tileId → {x, y, e, r} initial pose BEFORE ANY edits in the window
        this._moves = new Map(); // tileId → {dx, dy, de, dr, cx, cy} deltas over the window (from initial)
        this._stash = new Map(); // tileId → stain records removed with a deleted tile (restored on CTRL+Z)
    }
    register() {
        const sameScene = (doc) => !doc.parent || doc.parent.id === canvas.scene?.id;
        Hooks.on('preUpdateTile', (doc, changes) => {
            if (!game.user.isGM || !bloodEnabled())
                return;
            if (!sameScene(doc))
                return;
            if (changes.x === undefined && changes.y === undefined
                && changes.elevation === undefined && changes.rotation === undefined)
                return;
            // initial position/rotation BEFORE ALL edits in the window: deltas accumulate from it,
            // otherwise a second move within the same debounce window overwrote the first —
            // leaving blood permanently offset by half the actual displacement
            if (!this._oldPos.has(doc.id)) {
                this._oldPos.set(doc.id, {
                    x: doc.x, y: doc.y, e: elevOf(doc),
                    r: Number(doc.shape?.rotation ?? doc.rotation) || 0
                });
            }
        });
        Hooks.on('updateTile', (doc, changes) => {
            if (!sameScene(doc))
                return;
            // overlay layer is a child of the mesh: re-attaching/rebaking is only needed
            // when the mesh is recreated or changes frame (texture, dimensions, alpha).
            // Pure x/y/elevation/rotation are inherited from the mesh AUTOMATICALLY — nudging
            // here caused blood to detach for 400 ms and permanently on rotation
            const ch = changes ?? {};
            if (('texture' in ch) || ('width' in ch) || ('height' in ch) || ('alpha' in ch)) {
                try {
                    this.getRenderer?.()?.touchOverlay?.(doc.id);
                }
                catch { /* noop */ }
            }
            if (!game.user.isGM || !bloodEnabled())
                return;
            const old = this._oldPos.get(doc.id);
            if (!old)
                return; // position/angle/elevation unchanged (or foreign scene)
            const center = doc.shape?.center ?? doc.object?.center ?? doc;
            this._moves.set(doc.id, {
                dx: doc.x - old.x,
                dy: doc.y - old.y,
                de: elevOf(doc) - old.e,
                dr: (Number(doc.shape?.rotation ?? doc.rotation) || 0) - old.r, // degrees
                cx: center.x || 0,
                cy: center.y || 0
            });
            clearTimeout(this._timer);
            this._timer = setTimeout(() => this.flush(), 400);
        });
        Hooks.on('createTile', (doc) => {
            if (!game.user.isGM || !bloodEnabled())
                return;
            if (!sameScene(doc))
                return;
            // tile returned (native CTRL+Z delete-undo recreates it with the SAME id —
            // PlaceablesLayer._onUndoDelete, keepId: true): put stashed stains back
            const stashed = this._stash.get(doc.id);
            if (!stashed)
                return;
            this._stash.delete(doc.id);
            this.getStore()?.add(stashed);
        });
        Hooks.on('deleteTile', (doc) => {
            if (!game.user.isGM || !bloodEnabled())
                return;
            if (!sameScene(doc))
                return;
            this._oldPos.delete(doc.id);
            // immediately, without debounce: blood disappears WITH the tile (does not
            // fall down to the floor) and goes into the stash — native CTRL+Z delete-undo
            // restores the tile with the SAME id (keepId), and createTile pulls stains from stash
            this.dropTileBlood(doc.id);
        });
    }
    dispose() {
        clearTimeout(this._timer);
        this._timer = null;
        clearTimeout(this._batchTimer);
        this._batchTimer = null;
        this._pendingJobs.clear();
        this._oldPos.clear();
        this._moves.clear();
        this._stash.clear();
    }
    /** Apply one or more sequential tile move deltas `{dx, dy, de, dr, cx, cy}` to a stain's pose. */
    _applyStepsToPose(st, steps, tileId) {
        const r1 = (v) => Math.round(v * 10) / 10;
        let x = st.x;
        let y = st.y;
        let e = Number(st.e) || 0;
        let r = Number(st.r) || 0;
        let rotated = false;
        for (let i = 0; i < steps.length; i++) {
            const mv = steps[i];
            if (!mv || (!mv.dx && !mv.dy && !mv.de && !mv.dr))
                continue;
            if (mv.dr) {
                rotated = true;
                const rad = mv.dr * Math.PI / 180;
                const cos = Math.cos(rad), sin = Math.sin(rad);
                const px = x - mv.cx, py = y - mv.cy;
                x = r1(mv.cx + mv.dx + cos * px - sin * py);
                y = r1(mv.cy + mv.dy + sin * px + cos * py);
                r = Math.round((r + rad) * 1000) / 1000;
            }
            else {
                x = r1(x + mv.dx);
                y = r1(y + mv.dy);
            }
            e = r1(e + mv.de);
        }
        return rotated ? { x, y, e, r, tid: tileId } : { x, y, e, tid: tileId };
    }
    /** Remove and stash blood attached to a tile (on tile deletion). */
    dropTileBlood(tileId) {
        // Drop any queued/debounced move deltas for this deleted tile so background batches
        // can never resurrect or overwrite stashed stains on fast CTRL+Z undo.
        const unFlushedMove = this._moves.get(tileId);
        this._moves.delete(tileId);
        const pendingById = new Map();
        for (const [sid, job] of this._pendingJobs) {
            if (job.tileId === tileId) {
                pendingById.set(sid, job.steps);
                this._pendingJobs.delete(sid);
            }
        }
        if (!this._pendingJobs.size && this._batchTimer !== null) {
            clearTimeout(this._batchTimer);
            this._batchTimer = null;
        }
        const store = this.getStore();
        if (!store)
            return;
        const dying = store.stains.filter(st => st.tid === tileId);
        if (!dying.length)
            return;
        // Fold any un-applied pending deltas into the stashed copies so CTRL+Z restores a consistent pose.
        const stashed = dying.map((st) => {
            const steps = pendingById.get(st.i);
            const hasUnflushed = Boolean(unFlushedMove && (unFlushedMove.dx || unFlushedMove.dy || unFlushedMove.de || unFlushedMove.dr));
            if (!steps?.length && !hasUnflushed)
                return st;
            const allSteps = steps?.length ? (hasUnflushed ? [...steps, unFlushedMove] : steps) : [unFlushedMove];
            const patch = this._applyStepsToPose(st, allSteps, tileId);
            const { d, f, g, ...rest } = st;
            return { ...rest, ...patch };
        });
        this._stash.set(tileId, stashed);
        store.remove(dying.map(st => st.i));
    }
    flush() {
        const store = this.getStore();
        const moves = this._moves;
        this._moves = new Map();
        // initial poses for this window have been consumed: subsequent edits accumulate deltas afresh
        for (const id of moves.keys())
            this._oldPos.delete(id);
        if (!moves.size)
            return;
        // blood was disabled inside the 400 ms timer window (teardown nulled the store):
        // accumulated deltas above are already cleared, and an O(N) pass over null must not run
        if (!store)
            return;
        // single O(N) pass: enqueue move deltas for stains belonging to moved tiles.
        // If a stain already has an un-drained job from an earlier move, append the new delta
        // to its step list so sequential moves/rotations compose without losing displacement.
        let enqueued = 0;
        for (const st of store.stains) {
            if (st.tid === undefined)
                continue;
            const mv = moves.get(st.tid);
            if (!mv || (!mv.dx && !mv.dy && !mv.de && !mv.dr))
                continue;
            const existing = this._pendingJobs.get(st.i);
            if (existing && existing.tileId === st.tid) {
                existing.steps.push(mv);
            }
            else {
                this._pendingJobs.set(st.i, { tileId: st.tid, steps: [mv] });
            }
            enqueued++;
        }
        if (!enqueued && !this._pendingJobs.size)
            return;
        // Single active drain loop: cancel any previous timer before running the next chunk.
        if (this._batchTimer !== null) {
            clearTimeout(this._batchTimer);
            this._batchTimer = null;
        }
        this._drainPending(store);
    }
    _drainPending(store) {
        this._batchTimer = null;
        if (store !== this.getStore() || !this._pendingJobs.size) {
            if (store !== this.getStore())
                this._pendingJobs.clear();
            return;
        }
        const byId = store.byId instanceof Map ? store.byId : null;
        const findLive = byId
            ? (id) => byId.get(id)
            : (id) => store.stains.find(s => s.i === id);
        const reborn = [];
        let processed = 0;
        for (const [id, job] of this._pendingJobs) {
            if (processed >= TILE_REVALIDATE_BATCH)
                break;
            this._pendingJobs.delete(id);
            processed++;
            // Read live stain from store: skip deleted/reassigned stains so they never resurrect,
            // and preserve concurrent edits (e.g. rain-wash alpha or snow lv).
            const st = findLive(id);
            if (!st || st.tid !== job.tileId)
                continue;
            const patch = this._applyStepsToPose(st, job.steps, job.tileId);
            // strip d/f/g (stain is already on screen); recompute canonical w for blood only:
            // snow (m === 2) renders via the 3D heightfield and does not use wall profiles
            const { d, f, g, w, tid, ...rest } = st;
            const rec = { ...rest, ...patch };
            if (!rec.tid)
                delete rec.tid;
            if ((Number(rec.m) || 0) !== 2) {
                const nw = wallProfile({ x: rec.x, y: rec.y }, rec.s * WALL_RADIUS_K, rec.lvl ?? null) ?? undefined;
                if (nw)
                    rec.w = nw;
            }
            reborn.push(rec);
        }
        if (reborn.length) {
            if (typeof store.applyBatch === 'function') {
                store.applyBatch({ replace: reborn });
            }
            else {
                store.remove(reborn.map(r => r.i));
                store.add(reborn);
            }
        }
        if (this._pendingJobs.size > 0) {
            this._batchTimer = setTimeout(() => this._drainPending(store), 0);
        }
    }
}
