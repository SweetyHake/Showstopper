import { VignetteManager } from "./VignetteManager.js";
import { VignetteAPI, VIGNETTE_SOCKET_NS } from "./api/VignetteAPI.js";
import { registerVignetteSettings, applyVignetteOpacities } from "./VignetteSettings.js";
import { registerAPI, unregisterAPI } from "../core/runtime.mjs";
import { registerRawHandler } from "../core/socket-manager.mjs";
let _manager = null;
let _api = new VignetteAPI(null);
registerAPI("vignette", _api);
registerRawHandler(VIGNETTE_SOCKET_NS, (payload, senderId) => _api?._handleRemoteCommand(payload, senderId));
Hooks.once("init", () => {
    registerVignetteSettings();
    registerAPI("vignette", _api);
});
Hooks.once("ready", () => {
    _manager = new VignetteManager();
    _manager.init();
    if (!_api)
        _api = new VignetteAPI(_manager);
    else
        _api._attachManager(_manager);
    registerAPI("vignette", _api);
    console.log("Showstopper | Vignette инициализирован");
    // Apply saved opacities after initialization
    setTimeout(() => { try {
        applyVignetteOpacities();
    }
    catch (e) {
        console.warn("Showstopper | vignette: applyVignetteOpacities failed", e);
    } }, 0);
});
export function destroyVignette() {
    if (_manager) {
        _manager.destroy();
        _manager = null;
        _api?._attachManager(null);
        unregisterAPI("vignette");
    }
}
