/**
 * Shared CanvasAnimation.animate hook.
 * Allows multiple Showstopper subsystems (time-dilation, door-lighting) to share
 * a single libWrapper registration on CanvasAnimation.animate.
 */

const MODULE_ID = "showstopper";

export type CanvasAnimationMiddleware = (
  ctx: any,
  attributes: any,
  options: any,
  next: (attributes: any, options: any) => any
) => any;

const _middlewares: CanvasAnimationMiddleware[] = [];
let _installedTarget: string | null = null;
let _installedCls: any = null;

function resolveCanvasAnimationTarget(): { cls: any; target: string } | null {
  const g = globalThis as any;
  if (typeof g.foundry?.canvas?.animation?.CanvasAnimation?.animate === "function") {
    return {
      cls: g.foundry.canvas.animation.CanvasAnimation,
      target: "foundry.canvas.animation.CanvasAnimation.animate"
    };
  }
  if (typeof g.CanvasAnimation?.animate === "function") {
    return {
      cls: g.CanvasAnimation,
      target: "CanvasAnimation.animate"
    };
  }
  return null;
}

export function ensureCanvasAnimationHook(): boolean {
  const resolved = resolveCanvasAnimationTarget();
  if (!resolved) return false;
  if (_installedTarget && _installedCls === resolved.cls) return true;
  if (typeof (globalThis as any).libWrapper?.register !== "function") return false;

  (globalThis as any).libWrapper.register(
    MODULE_ID,
    resolved.target,
    function (this: any, wrapped: Function, attributes: any, options: any = {}) {
      const dispatch = (index: number, curAttrs: any, curOpts: any): any => {
        if (index >= _middlewares.length) {
          return wrapped.call(this, curAttrs, curOpts);
        }
        return _middlewares[index](this, curAttrs, curOpts, (nextAttrs: any, nextOpts: any) =>
          dispatch(index + 1, nextAttrs, nextOpts)
        );
      };
      return dispatch(0, attributes, options);
    },
    "WRAPPER"
  );
  _installedTarget = resolved.target;
  _installedCls = resolved.cls;
  return true;
}

export function registerCanvasAnimationMiddleware(middleware: CanvasAnimationMiddleware): boolean {
  if (!_middlewares.includes(middleware)) {
    _middlewares.push(middleware);
  }
  return ensureCanvasAnimationHook();
}
