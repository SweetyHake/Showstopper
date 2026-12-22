/**
 * Automatic combat attack animation triggers from midi-qol (`midi-qol.AttackRollComplete`).
 *
 * Hit/miss is read directly from the workflow (`workflow.hitTargets` — midi's already-resolved hits),
 * critical hit from `workflow.isCritical`, and attack total from `workflow.attackTotal`. This is more
 * accurate than the "total vs AC" heuristic in the dnd5e path of `attack.mjs`, which stays silent
 * whenever the midi trigger is active (`sAnimSettings.midiTrigger`, enabled by default) — otherwise
 * animations would play twice (both hooks fire on the rolling client).
 * The miss branch uses `determineMissState`: a midi miss (cover, Shield reaction, natural 1) can have
 * ANY total, so a `total >= AC` heuristic is forbidden on that branch.
 *
 * Automatic finisher playback when HP drops to 0 (`midi-qol.RollComplete`) is provided by
 * the `showstopper-plus` expansion module.
 */
import { aaDefersAttackToDamage, aaPlaysOnDamageMidi, aaSyncActive, classifyItemAttack, consumeDeferredDamageAttack, deferAttackForDamageRoll, flushUnclaimedAATicketsForToken, getAnimSettings, isDnd5e, isFirearmItem, resolveToken, determineMissState, midiTriggerActive, playAttackAnimation, waitForAATicket } from "./attack.mjs";
function midiActive() {
    return game.modules.get("midi-qol")?.active ?? false;
}
Hooks.on("midi-qol.AttackRollComplete", async (workflow) => {
    if (!midiActive() || !isDnd5e())
        return;
    if (workflow?.workflowOptions?.skipShowstopperAttackAnim)
        return;
    const settings = getAnimSettings();
    if (!midiTriggerActive(settings))
        return;
    const attacker = resolveToken(workflow.token);
    if (!attacker)
        return;
    // Melee, ranged, and spell attacks — shared classifier with the dnd5e path.
    const item = workflow.item ?? null;
    const attackType = workflow.activity?.attack?.type?.value
        ?? workflow.activity?.actionType
        ?? item?.system?.actionType;
    const classification = workflow.activity?.attack?.type?.classification ?? null;
    const delivery = classifyItemAttack(item, attackType, classification);
    const targetTokens = workflow.targets?.tokens
        ? [...workflow.targets.tokens]
        : [...(workflow.targets ?? [])].map((ref) => resolveToken(ref)).filter(Boolean);
    const target = targetTokens[0] ?? null;
    if (!delivery || !target || attacker.id === target.id) {
        flushUnclaimedAATicketsForToken(attacker.id);
        return;
    }
    const computeStateFor = (tok) => {
        const total = Number(workflow.attackTotal ?? 0);
        const AC = tok?.actor?.system?.attributes?.ac?.value;
        const hitTargets = workflow.hitTargets;
        const autoCheckHit = globalThis.MidiQOL?.configSettings?.autoCheckHit;
        const hasHitCollection = hitTargets != null && typeof hitTargets.has === "function";
        const hitCount = hitTargets?.count ?? hitTargets?.size ?? 0;
        const trustEmpty = autoCheckHit !== "none";
        const isHit = hasHitCollection && (hitCount > 0 || trustEmpty)
            ? (hitTargets.has(tok) === true || workflow.hitTargetsEC?.has?.(tok) === true)
            : (AC != null && total >= AC);
        if (isHit) {
            return workflow.isCritical === true ? "crit" : "hit";
        }
        if (workflow.isFumble === true) {
            return (delivery === "mwak" || isFirearmItem(item, delivery)) ? "fumble" : "miss";
        }
        if (AC != null) {
            return determineMissState(total, AC, tok, delivery);
        }
        return "miss";
    };
    const attackState = computeStateFor(target);
    const extraTargets = targetTokens
        .slice(1)
        .filter((tok) => Boolean(tok && tok.id !== attacker.id && tok.id !== target.id))
        .map((tok) => ({ target: tok, attackState: computeStateFor(tok) }));
    if ((attackState === "hit" || attackState === "crit") && aaDefersAttackToDamage(workflow.activity, settings, { midi: true, item })) {
        deferAttackForDamageRoll({
            attacker,
            target,
            extraTargets,
            attackState,
            item,
            delivery,
            activity: workflow.activity
        });
        return;
    }
    if (aaSyncActive(settings)) {
        // Allow AA's async `dnd5e.rollAttackV2` handler to finish registering its deferral ticket
        await waitForAATicket(attacker.id, 120);
    }
    // Deliberate await: callMidiHooks awaits handlers so midi's damage phase
    // (autoRollDamage) and subsequent hooks start AFTER the cinematic, not on top of it.
    await playAttackAnimation({ attacker, target, extraTargets, attackState, item, delivery, activity: workflow.activity });
});
Hooks.on("midi-qol.DamageRollComplete", async (workflow) => {
    if (!midiActive() || !isDnd5e())
        return;
    const settings = getAnimSettings();
    if (!midiTriggerActive(settings) || !aaSyncActive(settings) || !aaPlaysOnDamageMidi())
        return;
    await consumeDeferredDamageAttack({
        activity: workflow.activity ?? null,
        item: workflow.item ?? null,
        attackerToken: workflow.token ?? null,
        rolls: workflow.damageRolls ?? null,
        isCritical: workflow.isCritical === true,
        aaWaitMs: 120
    });
});
for (const hookName of ["midi-qol.preCleanup", "midi-qol.RollComplete"]) {
    Hooks.on(hookName, (workflow) => {
        const tok = resolveToken(workflow?.token);
        if (tok)
            flushUnclaimedAATicketsForToken(tok.id, { abort: Boolean(workflow?.aborted) });
    });
}
