/**
 * Shared AdaptiveLightingShader hooks (FRAGMENT_UNIFORMS getter and create).
 * Allows door-lighting and immersive-vision to compose cleanly via a single
 * libWrapper registration per target.
 */

const MODULE_ID = "showstopper";
const TARGET_UNIFORMS = "foundry.canvas.rendering.shaders.AdaptiveLightingShader.FRAGMENT_UNIFORMS";
const TARGET_CREATE = "foundry.canvas.rendering.shaders.AdaptiveLightingShader.create";

type UniformsCallback = (base: string) => string;
type CreateCallback = (shader: any, defaultUniforms?: any, options?: any) => void;

const _uniformCallbacks = new Set<UniformsCallback>();
const _createCallbacks = new Set<CreateCallback>();
let _uniformsInstalled = false;
let _createInstalled = false;

function ensureUniformsWrapper(): void {
  if (_uniformsInstalled) return;
  if (typeof libWrapper?.register !== "function") return;
  const ALS = foundry.canvas?.rendering?.shaders?.AdaptiveLightingShader;
  if (!ALS) return;
  const desc = Object.getOwnPropertyDescriptor(ALS, "FRAGMENT_UNIFORMS");
  if (!desc?.get) return;
  _uniformsInstalled = true;

  libWrapper.register(
    MODULE_ID,
    TARGET_UNIFORMS,
    function (this: any, wrapped: Function) {
      let result = wrapped.call(this);
      for (const cb of _uniformCallbacks) {
        result = cb(result);
      }
      return result;
    },
    "WRAPPER"
  );
}

function ensureCreateWrapper(): void {
  if (_createInstalled) return;
  if (typeof libWrapper?.register !== "function") return;
  const ALS = foundry.canvas?.rendering?.shaders?.AdaptiveLightingShader;
  if (typeof ALS?.create !== "function") return;
  _createInstalled = true;

  libWrapper.register(
    MODULE_ID,
    TARGET_CREATE,
    function (this: any, wrapped: Function, defaultUniforms?: any, options?: any) {
      const shader = wrapped.call(this, defaultUniforms, options);
      for (const cb of _createCallbacks) {
        cb(shader, defaultUniforms, options);
      }
      return shader;
    },
    "WRAPPER"
  );
}

export function registerLightingShaderUniformsHook(cb: UniformsCallback): void {
  _uniformCallbacks.add(cb);
  ensureUniformsWrapper();
}

export function registerLightingShaderCreateHook(cb: CreateCallback): void {
  _createCallbacks.add(cb);
  ensureCreateWrapper();
}
