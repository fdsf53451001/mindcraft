// Jev executor: "code computes, Jev picks" (TypeSafe Jev System One model via an OpenAI-style gateway,
// POST {url}/systemone). Design follows reports/JEV 動作執行器設計.md (P0 items):
//  - Candidate actions are generated and masked by code: only commands that can run now are offered
//    (survival actions + the executable steps of the current subgoal's recipe plan).
//  - Every option carries code-computed predicted outcomes (distance, what it produces, what is left).
//  - Subgoal completion, progress and loops are judged by code (inventory counts, remaining-work metric),
//    never by Jev (papers: Jev's progress judgements are near chance and it never chooses to abandon).
//  - Abstention is a companion yes/no "does any option fit?", not an "ask_planner" option.
//  - State is rebuilt before each call and the chosen action is re-validated before it runs.
// The LLM plans: it sets !subgoal(item, count) and handles players, failures and anything open-ended.
//
// Profile config: "decision_model": { "url": "http://host:port/v1", "model": "commandcode-plan/typesafe/jev",
//   "min_probability": 0.67, "uncertain_probability": 0.8, "max_consecutive": 3,
//   "max_subgoal_steps": 25, "no_progress_limit": 4, "timeout_ms": 8000 }
import { getKey } from '../utils/keys.js';
import * as world from './library/world.js';
import * as mc from '../utils/mcdata.js';
import { planSubgoal, executableOptions, remainingWork, inventoryCounts, canon, describePlan } from './library/subgoal_plan.js';

export class Decider {
    constructor(agent, config) {
        this.agent = agent;
        this.url = config.url.replace(/\/+$/, '') + '/systemone';
        this.model = config.model;
        this.min_probability = config.min_probability ?? 0.67;           // vendor starting point for Choice
        this.uncertain_probability = config.uncertain_probability ?? 0.8; // stricter when any_fits is in 0.3-0.7
        this.max_consecutive = config.max_consecutive ?? 3;              // without a subgoal
        this.max_subgoal_steps = config.max_subgoal_steps ?? 25;         // hard cap per subgoal
        this.no_progress_limit = config.no_progress_limit ?? 4;          // Jev actions without progress -> LLM
        this.timeout_ms = config.timeout_ms ?? 8000;
        this.api_key = getKey(config.api_key_name || 'OPENAI_API_KEY');
        this.consecutive = 0;
        this.blocked = {};        // option key -> decisions left blocked
        this.last_choice = null;
        this.subgoal = null;      // { item, count, steps, best, since_progress, recent: [command...] }
        this.stats = { jev_actions: 0, to_llm: 0, errors: 0, subgoals_done: 0, escalations: 0 };
    }

    // ---- subgoal API (used by !subgoal / !stop and persisted in memory.json) ----
    setSubgoal(item, count) {
        item = canon(item);
        if (mc.getItemId(item) == null) return `Unknown item "${item}".`;
        const have = inventoryCounts(this.agent.bot)[item] || 0;
        if (have >= count) return `Already have ${have} ${item}; subgoal not needed.`;
        const steps = planSubgoal(this.agent.bot, item, count);
        if (steps.some(s => s.type === 'unobtainable'))
            return `Cannot plan ${item}: ${describePlan(steps)}. Handle it yourself.`;
        this.subgoal = { item, count, steps: 0, best: Infinity, since_progress: 0, recent: [] };
        this.consecutive = 0;
        return `Subgoal set: ${count} ${item}. Plan: ${describePlan(steps)}. The executor will work on it and report back when done or stuck.`;
    }
    clearSubgoal() { this.subgoal = null; }
    getJson() {
        return { item: this.subgoal?.item, count: this.subgoal?.count, last_bed_time: this.last_bed_time || 0 };
    }
    loadJson(json) {
        if (json?.item) this.subgoal = { item: json.item, count: json.count, steps: 0, best: Infinity, since_progress: 0, recent: [] };
        this.last_bed_time = json?.last_bed_time || 0; // survive restarts, or the bot goes straight back to bed
    }

    // Returns { command } to run without the LLM, or { tier } to fall through to the LLM.
    async decide(history) {
        this._updateBlocked();
        const last = history[history.length - 1];
        if (!last) return this._toLLM(null);
        if (last.role === 'user') { // players always get the LLM
            // a new player instruction overrides the old subgoal; otherwise the executor would resume it
            // right after the LLM's first step (seen in game: "come to me and sleep here" mid-subgoal)
            if (this.subgoal) {
                const sg = this.subgoal;
                this.subgoal = null;
                this.agent.history.add('system', `(Executor subgoal ${sg.count} ${sg.item} was cancelled because a player spoke. Set it again with !subgoal if it is still wanted.)`);
            }
            return this._toLLM(null);
        }
        const bot = this.agent.bot;

        // ---- subgoal bookkeeping, all decided by code ----
        let subgoalOpts = [];
        let plan = null;
        if (this.subgoal) {
            const sg = this.subgoal;
            const have = inventoryCounts(bot)[sg.item] || 0;
            if (have >= sg.count) {
                this.subgoal = null;
                this.stats.subgoals_done++;
                return this._escalate(`Executor: subgoal complete, inventory has ${have} ${sg.item}. Decide the next step.`, 'smart');
            }
            plan = planSubgoal(bot, sg.item, sg.count);
            const work = remainingWork(plan);
            if (work < sg.best) { sg.best = work; sg.since_progress = 0; }
            if (sg.since_progress >= this.no_progress_limit)
                return this._escalateAndClear(`no progress after ${sg.since_progress} actions (last: ${sg.recent.slice(-3).join(', ')}). Remaining plan: ${describePlan(plan)}`);
            if (sg.steps >= this.max_subgoal_steps)
                return this._escalateAndClear(`step budget of ${this.max_subgoal_steps} used up. Remaining plan: ${describePlan(plan)}`);
            this._guardLoops(sg);
            subgoalOpts = executableOptions(bot, plan).filter(o => !this.blocked[o.key]);
            if (subgoalOpts.length === 0) {
                const blocked = Object.keys(this.blocked);
                return this._escalateAndClear(`no step can run right now` +
                    (blocked.length ? ` (blocked after failing or repeating without progress: ${blocked.join(', ')})` : '') +
                    `. Remaining plan: ${describePlan(plan)}`);
            }
        } else if (this.consecutive >= this.max_consecutive) {
            return this._toLLM('smart');
        }

        const options = {};
        for (const o of [...this.survivalOptions(), ...subgoalOpts]) options[o.key] = o;
        if (Object.keys(options).length === 0) return this._toLLM(null);

        const criteria = {};
        for (const key of shuffle(Object.keys(options))) criteria[key] = options[key].description; // order bias
        const questions = {
            next: {
                type: 'choice',
                instructions: 'Pick the action that best advances the subgoal while keeping the bot alive. Survival needs come before task progress.',
                criteria,
            },
            any_fits: {
                type: 'noul',
                instructions: 'Does at least one of the listed actions clearly fit the current situation?',
            },
        };

        let answers;
        try {
            answers = await this._request(this.buildState(history, plan), questions);
        } catch (e) {
            this.stats.errors++;
            console.warn('[jev] decision failed, using LLM:', e.message);
            return this._toLLM(null);
        }

        const fits = answers.any_fits?.noul ?? 0;
        const next = answers.next;
        const prob = next?.probabilities?.[next?.choice] ?? 0;
        let needed = fits >= 0.7 ? this.min_probability : this.uncertain_probability;
        // every option is a step of the same recipe plan (no survival trade-off): any of them makes
        // progress, so a split vote isn't risky (seen in game: collect log 0.6 vs craft stick -> needless LLM call)
        const all_plan_steps = Object.values(options).every(o => o.step);
        if (all_plan_steps && fits >= 0.3) needed = Math.min(needed, 0.5);
        if (fits < 0.3 || !next || !options[next.choice] || prob < needed) {
            console.log(`[jev] abstain (any_fits ${fits}, ${next?.choice} p ${prob}) -> LLM`);
            if (this.subgoal) {
                // first time: let the LLM take one step but keep the subgoal; second time: give it up
                this.subgoal.unsure = (this.subgoal.unsure || 0) + 1;
                if (this.subgoal.unsure >= 2)
                    return this._escalateAndClear(`executor unsure twice (best option ${next?.choice} p=${prob}, any_fits=${fits}). Remaining plan: ${describePlan(plan)}`);
                this.stats.escalations++;
                return this._escalate(`Executor is unsure about the next step for ${this.subgoal.count} ${this.subgoal.item} (options: ${Object.keys(options).join(', ')}). Take one step yourself; the executor resumes afterwards unless you !stop or set a new !subgoal.`, 'smart');
            }
            return this._toLLM(null);
        }

        // re-validate against fresh state right before acting (stale-state errors are invisible to Jev)
        const fresh = [...this.survivalOptions(), ...(this.subgoal ? executableOptions(bot, planSubgoal(bot, this.subgoal.item, this.subgoal.count)) : [])];
        const still = fresh.find(o => o.key === next.choice);
        if (!still) {
            console.log(`[jev] ${next.choice} no longer valid after re-check -> LLM`);
            return this._toLLM(null);
        }

        this.consecutive++;
        this.last_choice = next.choice;
        this.stats.jev_actions++;
        if (still.key === 'go_to_bed') this.last_bed_time = Date.now();
        if (this.subgoal) {
            this.subgoal.steps++;
            this.subgoal.since_progress++;
            this.subgoal.recent = [...this.subgoal.recent, still.command].slice(-6);
        }
        console.log(`[jev] ${next.choice} (p ${prob}, any_fits ${fits}) -> ${still.command}`, this.stats);
        return { command: still.command };
    }

    // after a Jev-chosen command ran: a failing choice is blocked for a while
    reportResult(failed) {
        if (failed && this.last_choice) this.blocked[this.last_choice] = 6;
        this.last_choice = null;
    }

    // same command 3+ times in the last 6 without progress -> mask it for 5 decisions
    _guardLoops(sg) {
        if (sg.since_progress < 2) return;
        const counts = {};
        for (const c of sg.recent) counts[c] = (counts[c] || 0) + 1;
        for (const [cmd, n] of Object.entries(counts)) {
            if (n < 3) continue;
            const key = cmd.match(/^!(\w+)\("([^"]+)"/);
            if (!key) continue;
            const prefix = { collectBlocks: 'collect_', searchForBlock: 'find_', craftRecipe: 'craft_', smeltItem: 'smelt_' }[key[1]];
            if (prefix) this.blocked[prefix + key[2]] = 5;
        }
    }

    _escalateAndClear(reason) {
        const sg = this.subgoal;
        this.subgoal = null;
        this.stats.escalations++;
        return this._escalate(`Executor stopped working on ${sg.count} ${sg.item}: ${reason}. Decide how to proceed (you can set a new !subgoal).`, 'smart');
    }

    _escalate(message, tier) {
        console.log('[jev] escalate:', message);
        this.agent.history.add('system', message);
        return this._toLLM(tier);
    }

    _toLLM(tier) {
        this.consecutive = 0;
        this.stats.to_llm++;
        return { tier };
    }

    _updateBlocked() {
        for (const k of Object.keys(this.blocked)) {
            if (--this.blocked[k] <= 0) delete this.blocked[k];
        }
    }

    // survival actions, only when they apply; descriptions state concrete consequences
    survivalOptions() {
        const bot = this.agent.bot;
        const opts = [];
        const add = (key, command, does, predicted) => {
            if (!this.blocked[key]) opts.push({ key, command, description: { does, predicted } });
        };
        const t = bot.time?.timeOfDay ?? 0;
        const night = t >= 12542 && t < 23460;

        // on multiplayer servers sleeping only skips the night if enough players sleep: the bot gets into
        // bed, wakes up, and it is still night. Don't keep offering it (seen in game right after a restart).
        const bed = this._nearestBedDistance();
        const slept_recently = Date.now() - (this.last_bed_time || 0) < 120000;
        if (night && bed !== null && !slept_recently)
            add('go_to_bed', '!goToBed', 'walk to the bed and sleep', `bed is ${bed} blocks away; ends the night so phantoms and night mobs stop spawning`);

        // while working on a subgoal only offer food when it matters (<=6: no regen/sprint); a near-tie
        // between "eat a bit" and "keep working" made Jev abstain and abandon the subgoal in testing
        if (bot.food <= (this.subgoal ? 6 : 14)) {
            const foods = bot.registry?.foodsByName || {};
            const food = bot.inventory.items()
                .filter(i => foods[i.name] && !['rotten_flesh', 'spider_eye', 'poisonous_potato', 'pufferfish'].includes(i.name))
                .sort((a, b) => (foods[b.name].foodPoints || 0) - (foods[a.name].foodPoints || 0))[0];
            if (food) {
                const pts = foods[food.name].foodPoints || 0;
                add('eat_food', `!consume("${food.name}")`, `eat ${food.name}`,
                    `hunger ${bot.food} -> ${Math.min(20, bot.food + pts)}` + (bot.food <= 6 ? '; below 7 the bot cannot sprint and health does not regenerate' : ''));
            }
        }

        const enemy = world.getNearestEntityWhere(bot, e => mc.isHostile(e), 12);
        if (enemy && bot.health <= 8)
            add('run_away', '!moveAway(16)', `run 16 blocks away from the ${enemy.name}`,
                `health is ${Math.round(bot.health)}/20, one or two more hits could kill the bot` + (enemy.name === 'phantom' ? '; phantoms fly and follow, so running rarely escapes them' : ''));

        const pos = bot.entity.position;
        let roofed = false;
        for (let i = 2; i < 48; i++) {
            const b = bot.blockAt(pos.offset(0, i, 0));
            if (b && b.boundingBox !== 'empty') { roofed = true; break; }
        }
        if (roofed && pos.y < 50 && !this.subgoal) // underground is normal while mining for a subgoal
            add('climb_to_surface', '!goToSurface', 'climb/dig back up to the surface', `bot is underground at y=${Math.round(pos.y)}`);
        return opts;
    }

    _nearestBedDistance() {
        const bot = this.agent.bot;
        const beds = world.getNearestBlocksWhere(bot, b => b.name.endsWith('_bed'), 32, 1);
        if (beds.length === 0) return null;
        const p = beds[0].position || beds[0];
        return Math.round(bot.entity.position.distanceTo(p));
    }

    // compact, deduplicated state with the subgoal first (evidence in the middle of long contexts is used least)
    buildState(history, plan) {
        const bot = this.agent.bot;
        const p = bot.entity.position;
        const t = bot.time?.timeOfDay ?? 0;
        const hostiles = [];
        for (const e of Object.values(bot.entities || {})) {
            if (e !== bot.entity && mc.isHostile(e) && e.position.distanceTo(p) < 16)
                hostiles.push(`${e.name} ${Math.round(e.position.distanceTo(p))}m`);
        }
        const sg = this.subgoal;
        const lines = [];
        if (sg) {
            const have = inventoryCounts(bot)[sg.item] || 0;
            lines.push(`subgoal: ${sg.item} x${sg.count} (have ${have})`);
            if (plan) lines.push(`remaining plan: ${describePlan(plan)}`);
        } else {
            lines.push('subgoal: none');
        }
        lines.push(`health ${Math.round(bot.health)}/20, hunger ${bot.food}/20`);
        lines.push(`time: ${t >= 12542 && t < 23460 ? 'night' : 'day'}, position ${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)}`);
        lines.push(`nearby hostiles: ${hostiles.slice(0, 5).join(', ') || 'none'}`);
        const inv = Object.entries(inventoryCounts(bot)).map(([k, v]) => `${k} ${v}`).join(', ');
        lines.push(`inventory: ${inv || 'empty'}`);
        const lastSys = history.slice().reverse().find(m => m.role === 'system');
        if (lastSys) lines.push(`last result: ${String(lastSys.content).replace(/\s+/g, ' ').slice(0, 200)}`);
        return lines.join('\n');
    }

    async _request(state, questions) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), this.timeout_ms);
        try {
            const res = await fetch(this.url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${this.api_key}` },
                body: JSON.stringify({ model: this.model, state, questions }),
                signal: ctrl.signal,
            });
            const body = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(`HTTP ${res.status}: ${body?.error?.message || 'unknown error'}`);
            if (!body.answers) throw new Error('response has no answers');
            return body.answers;
        } finally {
            clearTimeout(timer);
        }
    }
}

function shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}
