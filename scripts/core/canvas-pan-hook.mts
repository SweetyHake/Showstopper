/**
 * Shared Canvas#animatePan hook.
 * Allows smooth-camera and boundless-ux/character-pins to compose on
 * foundry.canvas.Canvas.prototype.animatePan via a single libWrapper MIXED wrapper.
 */

const MODULE_ID = "showstopper";
const TARGET = "foundry.canvas.Canvas.prototype.animatePan";

export type CanvasAnimatePanMiddleware = (
  cv: any,
  target: any,
  options: any,
  next: (target?: any, options?: any) => any
) => any;

interface MiddlewareEntry {
  fn: CanvasAnimatePanMiddleware;
  priority: number;
}

const _entries: MiddlewareEntry[] = [];
let _installed = false;

function ensureInstalled(): boolean {
  if (_installed) return true;
  if (typeof (globalThis as any).libWrapper?.register !== "function") return false;
  const CanvasCls = (globalThis as any).foundry?.canvas?.Canvas;
  if (typeof CanvasCls?.prototype?.animatePan !== "function") return false;
  _installed = true;

  (globalThis as any).libWrapper.register(
    MODULE_ID,
    TARGET,
    function (this: any, wrapped: Function, target?: any, options?: any) {
      const snapshot = _entries.slice();
      const dispatch = (index: number, curTarget: any, curOpts: any): any => {
        if (index >= snapshot.length) {
          return wrapped.call(this, curTarget, curOpts);
        }
        return snapshot[index].fn(this, curTarget, curOpts, (nTarget?: any, nOpts?: any) =>
          dispatch(index + 1, nTarget, nOpts)
        );
      };
      return dispatch(0, target, options);
    },
    "MIXED"
  );
  return true;
}

export function registerCanvasAnimatePanMiddleware(
  fn: CanvasAnimatePanMiddleware,
  priority = 0
): () => void {
  ensureInstalled();
  const existing = _entries.find((e) => e.fn === fn);
  if (!existing) {
    _entries.push({ fn, priority });
    _entries.sort((a, b) => b.priority - a.priority);
  }
  return () => {
    const idx = _entries.findIndex((e) => e.fn === fn);
    if (idx !== -1) _entries.splice(idx, 1);
  };
}
