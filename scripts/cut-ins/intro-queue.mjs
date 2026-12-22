import { MODULE_ID } from '../config.mjs';
import { stopAllSynthSounds } from './utils/sound-synth.mjs';
class IntroductionQueue {
    #queue = [];
    #isPlaying = false;
    #currentCleanup = null;
    #currentRunId = 0;
    #skippedRunId = 0;
    get isPlaying() {
        return this.#isPlaying;
    }
    add(executeFunc, cleanupFunc = null) {
        this.#queue.push({ execute: executeFunc, cleanup: cleanupFunc });
        this.#processQueue();
    }
    /**
     * Allows the active intro to register a force-close callback right after
     * creating its DOM overlay or application window.
     * If skip()/clear() was called while the intro was still preparing async data,
     * the cleanup runs immediately instead of leaving an orphaned overlay.
     * @param {Function|null} cleanupFunc
     */
    setCurrentCleanup(cleanupFunc) {
        if (!this.#isPlaying)
            return;
        if (this.#skippedRunId === this.#currentRunId) {
            if (typeof cleanupFunc === 'function') {
                try {
                    cleanupFunc();
                }
                catch (e) {
                    console.error(`${MODULE_ID} | Deferred intro skip cleanup failed:`, e);
                }
            }
            return;
        }
        this.#currentCleanup = cleanupFunc;
    }
    async #processQueue() {
        if (this.#isPlaying || this.#queue.length === 0)
            return;
        this.#isPlaying = true;
        const runId = ++this.#currentRunId;
        this.#skippedRunId = 0;
        const { execute, cleanup } = this.#queue.shift();
        this.#currentCleanup = cleanup;
        try {
            await execute(runId);
            // If skip() ran before cleanup was registered and execute() settled
            // without calling complete(), unlock the queue now.
            if (this.#skippedRunId === runId && this.#currentRunId === runId && this.#isPlaying) {
                this.#isPlaying = false;
                this.#currentCleanup = null;
                this.#processQueue();
            }
        }
        catch (error) {
            console.error(`${MODULE_ID} | Error playing introduction:`, error);
            // Only run cleanup / advance the queue if THIS run still owns the active slot.
            if (this.#currentRunId === runId) {
                const activeCleanup = this.#currentCleanup ?? cleanup;
                this.#currentCleanup = null;
                try {
                    activeCleanup?.();
                }
                catch (e) {
                    console.error(`${MODULE_ID} | Intro cleanup failed:`, e);
                }
                if (this.#currentRunId === runId && this.#isPlaying) {
                    this.#isPlaying = false;
                    this.#currentCleanup = null;
                    this.#processQueue();
                }
            }
        }
    }
    complete(expectedRunId) {
        // Guard against double complete(): after the error path resets the slot,
        // a late complete() from the failed effect must not advance over the next item.
        if (!this.#isPlaying)
            return;
        if (expectedRunId !== undefined && expectedRunId !== this.#currentRunId)
            return;
        this.#isPlaying = false;
        this.#currentCleanup = null;
        this.#processQueue();
    }
    skip() {
        if (this.#isPlaying) {
            const runId = this.#currentRunId;
            this.#skippedRunId = runId;
            if (this.#currentCleanup) {
                const cleanup = this.#currentCleanup;
                this.#currentCleanup = null;
                try {
                    cleanup();
                }
                catch (e) {
                    console.error(`${MODULE_ID} | Intro skip cleanup failed:`, e);
                }
                // Fallback if a custom cleanup callback did not call complete()
                if (this.#currentRunId === runId && this.#isPlaying) {
                    this.complete(runId);
                }
            }
        }
        // Synthesized sounds aren't bound to effect instances — stop them explicitly,
        // otherwise a skipped intro keeps playing audio for 3+ seconds.
        stopAllSynthSounds();
    }
    clear() {
        this.#queue = [];
        this.skip();
    }
}
export const introQueue = new IntroductionQueue();
