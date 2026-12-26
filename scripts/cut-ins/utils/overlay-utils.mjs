import { MODULE_ID } from '../../config.mjs';
import { BaseEffect } from '../base-effect.mjs';
import { introQueue } from '../intro-queue.mjs';
import { stopAllSynthSounds } from './sound-synth.mjs';
const activeOverlays = new Set();
const FONT_GROUPS = {
    all: {
        id: 'ss-google-fonts-all',
        href: 'https://fonts.googleapis.com/css2?family=Bad+Script&family=Cinzel:wght@400;600;700;800;900&family=Cormorant+Garamond:ital,wght@0,400;0,500;0,600;0,700;1,400;1,500;1,600&family=Cormorant+SC:wght@500;600;700&family=Exo+2:wght@400;500;600;700&family=Inter:wght@400;500;600&family=JetBrains+Mono:wght@400;500;700&family=Old+Standard+TT:ital,wght@0,400;0,700;1,400&family=Oswald:wght@400;500;600;700&family=PT+Mono&family=PT+Serif:ital,wght@0,400;0,700;1,400&family=Pathway+Gothic+One&family=Playfair+Display:ital,wght@0,600;0,700;0,900;1,400;1,600;1,700&family=Playfair+Display+SC:wght@700;900&family=Roboto+Condensed:wght@600;700&family=Russo+One&family=Rye&family=Tektur:wght@600;700;800&family=Yeseva+One&display=swap'
    },
    'epic-rolls': {
        id: 'ss-google-fonts-epic-rolls',
        href: 'https://fonts.googleapis.com/css2?family=Cinzel:wght@400;600;700;900&family=Cormorant+Garamond:ital,wght@0,400;0,500;0,600;0,700;1,400;1,500;1,600&family=Inter:wght@400;500;600&family=PT+Serif:ital,wght@0,400;0,700;1,400&display=swap'
    },
    russo: {
        id: 'ss-google-fonts-russo',
        href: 'https://fonts.googleapis.com/css2?family=Russo+One&display=swap'
    }
};
const _loadedFontGroups = new Set();
/**
 * Lazily injects a non-render-blocking Google Fonts `<link rel="stylesheet">`
 * (with `display=swap` and ID deduplication) on first cut-in / epic-roll use.
 */
export function ensureCutInFonts(group = 'all') {
    if (typeof document === 'undefined' || !document.head)
        return;
    if (_loadedFontGroups.has('all') || _loadedFontGroups.has(group))
        return;
    const spec = FONT_GROUPS[group] ?? FONT_GROUPS.all;
    if (document.getElementById(FONT_GROUPS.all.id) || document.getElementById(spec.id)) {
        _loadedFontGroups.add(group);
        return;
    }
    const link = document.createElement('link');
    link.id = spec.id;
    link.rel = 'stylesheet';
    link.href = spec.href;
    document.head.appendChild(link);
    _loadedFontGroups.add(group);
}
/**
 * Force-close all active intro overlays on scene teardown.
 * Otherwise overlays linger in the DOM, keydown listeners leak,
 * and introQueue stays permanently blocked.
 */
Hooks.on('canvasTearDown', () => {
    for (const close of [...activeOverlays]) {
        try {
            close(false);
        }
        catch (e) {
            console.error(`${MODULE_ID} | intro overlay teardown close failed`, e);
        }
    }
    activeOverlays.clear();
});
export function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}
/**
 * Creates a fullscreen intro DOM overlay with a unified lifecycle:
 *  - unique id (randomID instead of Date.now)
 *  - click-to-close (after clickDelay) and Escape-to-close
 *  - optional auto-close after autoCloseDelay (0 = disabled)
 *  - listener cleanup, DOM removal, and single-shot onClose invocation
 *  - global registry tracking (canvasTearDown closes everything)
 *
 * @param {object} opts
 * @param {string} opts.html               Root overlay HTML markup
 * @param {number} [opts.clickDelay=1500]  Delay before clicks are accepted (ms)
 * @param {number} [opts.autoCloseDelay=0] Auto-close delay in ms
 * @param {string} [opts.closeClass='']    Closing animation CSS class
 * @param {number} [opts.fadeMs=600]       Closing animation duration in ms
 * @param {Function} [opts.onClose]        Close callback (e.g. introQueue.complete + resolve)
 * @returns {{ overlay: HTMLElement, close: (animate?: boolean) => void }}
 */
export function createIntroOverlay({ html, clickDelay = 1500, autoCloseDelay = 0, closeClass = '', fadeMs = 600, onClose = null }) {
    ensureCutInFonts('all');
    const container = document.createElement('div');
    container.innerHTML = html;
    const overlay = container.firstElementChild;
    if (!overlay) {
        throw new Error('createIntroOverlay: html must produce a root element');
    }
    overlay.id = `intro-${foundry.utils.randomID()}`;
    document.body.appendChild(overlay);
    let closed = false;
    let closing = false;
    let canClick = false;
    let clickTimer = null;
    let autoCloseTimer = null;
    let fadeTimer = null;
    const finish = () => {
        if (closed)
            return;
        closed = true;
        closing = true;
        clearTimeout(clickTimer);
        clearTimeout(autoCloseTimer);
        clearTimeout(fadeTimer);
        window.removeEventListener('keydown', escHandler, true);
        overlay.remove();
        activeOverlays.delete(close);
        // Overlay is closing — stop any playing intro sound so it doesn't keep playing
        // orphaned (previously the handle was lost via fire-and-forget BaseEffect.playSound)
        try {
            BaseEffect.stopIntroSound();
        }
        catch (e) { /* noop */ }
        try {
            stopAllSynthSounds();
        }
        catch (e) { /* noop */ }
        if (typeof onClose === 'function') {
            try {
                onClose();
            }
            catch (e) {
                console.error(`${MODULE_ID} | intro onClose failed`, e);
            }
        }
    };
    const close = (animate = true) => {
        if (closed)
            return;
        if (!animate || !closeClass) {
            finish();
            return;
        }
        if (closing)
            return;
        closing = true;
        clearTimeout(autoCloseTimer);
        const reducedMotion = Boolean(globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
        const effectiveFadeMs = reducedMotion ? Math.min(fadeMs, 100) : fadeMs;
        overlay.style.pointerEvents = 'none';
        overlay.classList.add(closeClass);
        // Fade out audio smoothly alongside the visual exit instead of cutting it abruptly in finish()
        try {
            BaseEffect.fadeOutIntroSound(Math.min(effectiveFadeMs, 420));
        }
        catch (e) { /* noop */ }
        try {
            stopAllSynthSounds();
        }
        catch (e) { /* noop */ }
        fadeTimer = setTimeout(finish, effectiveFadeMs);
    };
    const clickHandler = (e) => {
        if (!canClick) {
            e.preventDefault();
            e.stopPropagation();
            return;
        }
        // Allow selecting text or dragging a scrollable description's scrollbar without dismissing
        try {
            const sel = globalThis.getSelection?.();
            if (sel && sel.type === 'Range' && sel.toString().trim().length > 0)
                return;
        }
        catch { /* ignore */ }
        const target = e.target;
        if (target && target !== overlay && target.scrollHeight > target.clientHeight + 2) {
            const rect = target.getBoundingClientRect?.();
            if (rect && e.clientX >= rect.left + target.clientWidth) {
                return;
            }
        }
        close();
    };
    const escHandler = (e) => {
        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
            close();
        }
    };
    overlay.addEventListener('click', clickHandler);
    window.addEventListener('keydown', escHandler, true);
    clickTimer = setTimeout(() => {
        canClick = true;
    }, clickDelay);
    if (autoCloseDelay > 0) {
        autoCloseTimer = setTimeout(() => close(), autoCloseDelay);
    }
    activeOverlays.add(close);
    introQueue.setCurrentCleanup(() => close(false));
    return { overlay, close };
}
