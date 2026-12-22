/**
 * Shared helpers for the optional Showstopper <-> Boundless UX integration
 * (Location POI pins, Character portrait pins, Cinematic Camera Flight, GM Fog Brush).
 */

export const BOUNDLESS_ID = 'boundless';
export const SHOWSTOPPER_ID = 'showstopper';

export function getBoundlessController(): any {
  const b = (globalThis as any).Boundless;
  return b && typeof b === 'object' ? b : null;
}

export function isBoundlessMounted(): boolean {
  const b = getBoundlessController();
  return Boolean(b?.active && !b?._mounting);
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge0 === edge1) return x < edge0 ? 0 : 1;
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

export function escapeHtml(str: unknown): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function loc(key: string, fallback = ''): string {
  const i18n = (globalThis as any).game?.i18n;
  return i18n?.has?.(key) ? i18n.localize(key) : (fallback || key);
}

export function isTextureUsable(tex: any): boolean {
  return Boolean(tex && !tex.destroyed && tex.baseTexture && !tex.baseTexture.destroyed);
}

export function resolveFoundryRoute(src: string): string {
  if (!src || typeof src !== 'string') return src;
  if (/^(?:https?:|data:|blob:|file:|\/\/)/i.test(src)) return src;
  const getRoute = (globalThis as any).foundry?.utils?.getRoute;
  if (typeof getRoute === 'function') {
    try {
      return getRoute(src);
    } catch { /* ignore */ }
  }
  return src;
}

export function getLiveStageTransform(
  stageScale: number,
  px: number,
  py: number,
  sw: number,
  sh: number
): { a: number; d: number; tx: number; ty: number } {
  const stage = (globalThis as any).canvas?.stage;
  const a = stageScale;
  const d = stage?.scale?.y || stageScale;
  const posX = Number.isFinite(stage?.position?.x) ? stage.position.x : sw * 0.5;
  const posY = Number.isFinite(stage?.position?.y) ? stage.position.y : sh * 0.5;
  return { a, d, tx: posX - px * a, ty: posY - py * d };
}

/**
 * Evaluate Foundry v14 token ownership permission without materializing lazy ActorDelta.
 * Precedence matches Foundry v14: delta[uid] -> base[uid] -> delta.default -> base.default.
 */
export function hasTokenPermissionLazy(doc: any, user: any, level: string | number = 'OWNER'): boolean {
  if (!doc || !user) return false;
  if (user.isGM) return true;
  if (!doc.isLazyDelta) {
    try {
      if (typeof doc.testUserPermission === 'function') return Boolean(doc.testUserPermission(user, level));
      if (level === 'OWNER' && 'isOwner' in doc) return Boolean(doc.isOwner);
      return Boolean(doc.baseActor?.testUserPermission?.(user, level));
    } catch {
      return false;
    }
  }
  const levels = (globalThis as any).CONST?.DOCUMENT_OWNERSHIP_LEVELS
    || { NONE: 0, LIMITED: 1, OBSERVER: 2, OWNER: 3, INHERIT: -1 };
  const levelKey = typeof level === 'string' ? level.toUpperCase() : level;
  const reqLvl = typeof level === 'number' ? level : (levels[levelKey] ?? 3);
  const inheritLvl = levels.INHERIT ?? -1;
  const deltaOwn = doc._source?.delta?.ownership;
  const baseOwn = doc.baseActor?.ownership;
  const uid = user.id;

  if (uid && typeof deltaOwn?.[uid] === 'number' && deltaOwn[uid] !== inheritLvl) {
    return deltaOwn[uid] >= reqLvl;
  }
  if (uid && typeof baseOwn?.[uid] === 'number' && baseOwn[uid] !== inheritLvl) {
    return baseOwn[uid] >= reqLvl;
  }
  if (typeof deltaOwn?.default === 'number' && deltaOwn.default !== inheritLvl) {
    return deltaOwn.default >= reqLvl;
  }
  if (typeof baseOwn?.default === 'number' && baseOwn.default !== inheritLvl) {
    return baseOwn.default >= reqLvl;
  }
  if (!baseOwn && typeof doc.baseActor?.testUserPermission === 'function') {
    try {
      return Boolean(doc.baseActor.testUserPermission(user, levelKey));
    } catch {
      return false;
    }
  }
  return reqLvl <= 0;
}
