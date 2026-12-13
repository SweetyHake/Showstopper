/**
 * Shared BaseLightSource#_updateCommonUniforms hook.
 * libWrapper forbids a single module from registering two wrappers on the same
 * target, so subsystems that feed custom light-shader uniforms (door-lighting,
 * immersive-vision) register callbacks here instead of calling libWrapper twice.
 */

const MODULE_ID = "showstopper";
const TARGET = "foundry.canvas.sources.BaseLightSource.prototype._updateCommonUniforms";

type LightUniformsCallback = (source: any, shader: any) => void;

const _callbacks = new Set<LightUniformsCallback>();
let _installed = false;

function installWrapper(): void {
  if (_installed) return;
  if (typeof libWrapper?.register !== "function") return;
  const BaseLightCls = foundry.canvas?.sources?.BaseLightSource;
  if (!BaseLightCls?.prototype?._updateCommonUniforms) return;
  _installed = true;

  libWrapper.register(
    MODULE_ID,
    TARGET,
    function (this: any, wrapped: Function, shader: any) {
      wrapped.call(this, shader);
      for (const cb of _callbacks) cb(this, shader);
    },
    "WRAPPER"
  );
}

export function registerBaseLightUniformsHook(cb: LightUniformsCallback): void {
  _callbacks.add(cb);
  installWrapper();
}
