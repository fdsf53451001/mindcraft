// "System One" decision layer using TypeSafe Jev (via an OpenAI-style gateway such as magpie, POST {url}/systemone).
//
// Before each LLM turn, code builds a short list of concrete candidate actions that make sense right now
// (go to bed, eat, flee, repeat the last successful gather, ...) plus "ask_planner". Jev picks one in a
// single forward pass (~1-2s, no text generation). If it is confident and didn't pick ask_planner, the
// command runs directly and the LLM is not called at all. The same request also asks whether the step
// needs careful reasoning, which the prompter uses to choose the fast or the smart LLM.
//
// Profile config (all optional except url/model):
//   "decision_model": { "url": "http://host:port/v1", "model": "commandcode-plan/typesafe/jev",
//                       "min_probability": 0.7, "min_confidence": 0.5, "max_consecutive": 3, "timeout_ms": 8000 }
// Acceptance: the chosen option's probability >= min_probability AND Jev's confidence >= min_confidence.
// Jev doesn't know Minecraft rules on its own, so option descriptions spell out the consequences
// (tested: "eat" lost to "repeat mining" 0.06 vs 0.94 at hunger 6 until the description explained low hunger).
import { getKey } from '../utils/keys.js';
import * as world from './library/world.js';
import * as mc from '../utils/mcdata.js';

const REPEATABLE = ['!collectBlocks', '!smeltItem', '!craftRecipe', '!searchForBlock'];

export class Decider {
    constructor(agent, config) {
        this.agent = agent;
        this.url = config.url.replace(/\/+$/, '') + '/systemone';
        this.model = config.model;
        this.min_probability = config.min_probability ?? 0.7;
        this.min_confidence = config.min_confidence ?? 0.5;
        this.max_consecutive = config.max_consecutive ?? 3;
        this.timeout_ms = config.timeout_ms ?? 8000;
        this.api_key = getKey(config.api_key_name || 'OPENAI_API_KEY');
        this.consecutive = 0;     // decisions made by Jev in a row without the LLM
        this.blocked = {};        // option key -> decisions left to stay blocked (after it failed)
        this.last_choice = null;
        this.stats = { jev_actions: 0, to_llm: 0, errors: 0 };
    }

    // Returns { command } to run without the LLM, or { tier: 'fast'|'smart'|null } to fall through to the LLM.
    async decide(history, source) {
        const self_prompt = source === 'system' || source === this.agent.name;
        this._updateBlocked();
        if (!self_prompt) return this._toLLM(null);              // players always get the LLM
        if (this.consecutive >= this.max_consecutive) return this._toLLM('smart'); // let the planner re-check

        const options = this.buildOptions(history);
        const questions = {
            needs_reasoning: {
                type: 'noul',
                instructions: 'Does choosing the next step need careful multi-step reasoning, e.g. a new or complex goal, a confusing situation, or recovering from a failure?',
            },
        };
        // survival options go in one multiple-choice question (Jev picks well between concrete options)
        const survival = Object.keys(options).filter(k => k !== 'ask_planner' && k !== 'repeat_last');
        if (survival.length > 0) {
            const criteria = {};
            for (const k of [...survival, 'ask_planner']) criteria[k] = options[k].description;
            questions.next = {
                type: 'choice',
                instructions: 'You control a Minecraft bot. Which option is the best next step right now? Survival needs come before task progress.',
                criteria,
            };
        }
        // "keep going?" is asked as yes/no: as a choice vs ask_planner Jev sat at ~50/50, as a yes/no it
        // separated cleanly (10/64 logs: 0.83, 64/64: 0.11)
        if (options.repeat_last) {
            questions.repeat = { type: 'noul', instructions: options.repeat_last.question };
        }

        let answers;
        try {
            answers = await this._request(this.buildState(history), questions);
        } catch (e) {
            this.stats.errors++;
            console.warn('[jev] decision failed, using LLM:', e.message);
            return this._toLLM(null);
        }

        const needs = answers.needs_reasoning?.noul;
        const tier = typeof needs === 'number' ? (needs >= 0.5 ? 'smart' : 'fast') : null;
        const next = answers.next;
        const opt_cfg = options[next?.choice];
        const prob = next?.probabilities?.[next?.choice] ?? 0;
        const min_prob = opt_cfg?.min_probability ?? this.min_probability;
        const min_conf = opt_cfg?.min_confidence ?? this.min_confidence;
        if (next && next.choice !== 'ask_planner' && opt_cfg && prob >= min_prob && next.confidence >= min_conf) {
            const opt = options[next.choice];
            this.consecutive++;
            this.last_choice = next.choice;
            this.stats.jev_actions++;
            console.log(`[jev] chose ${next.choice} (conf ${next.confidence}) -> ${opt.command}`, this.stats);
            return { command: opt.command };
        }
        const repeat = answers.repeat?.noul;
        if (options.repeat_last && typeof repeat === 'number' && repeat >= this.min_probability) {
            this.consecutive++;
            this.last_choice = 'repeat_last';
            this.stats.jev_actions++;
            console.log(`[jev] repeat (p ${repeat}) -> ${options.repeat_last.command}`, this.stats);
            return { command: options.repeat_last.command };
        }
        console.log(`[jev] -> LLM (${tier || 'default'} tier; choice ${next?.choice ?? 'n/a'} conf ${next?.confidence ?? 'n/a'})`);
        return this._toLLM(tier);
    }

    // call after a Jev-chosen command ran, so a failing choice isn't picked again right away
    reportResult(failed) {
        if (failed && this.last_choice) this.blocked[this.last_choice] = 6;
        this.last_choice = null;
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

    buildOptions(history) {
        const bot = this.agent.bot;
        const opts = {};
        const add = (key, description, command, extra = {}) => {
            if (!this.blocked[key]) opts[key] = { description, command, ...extra };
        };
        const t = bot.time?.timeOfDay ?? 0;
        const night = t >= 12542 && t < 23460;

        const bed = this._nearestBedDistance();
        if (night && bed !== null)
            add('go_to_bed', `Sleep in the bed ${bed} blocks away: ends the night, so phantoms and night mobs stop spawning`, '!goToBed');

        if (bot.food <= 14) {
            const foods = bot.registry?.foodsByName || {};
            const food = bot.inventory.items()
                .filter(i => foods[i.name] && !['rotten_flesh', 'spider_eye', 'poisonous_potato', 'pufferfish'].includes(i.name))
                .sort((a, b) => (foods[b.name].foodPoints || 0) - (foods[a.name].foodPoints || 0))[0];
            if (food) add('eat', `Eat ${food.name} now: hunger is ${bot.food}/20` + (bot.food <= 6 ? ', which is low (below 7 the bot cannot sprint and health stops regenerating)' : ''), `!consume("${food.name}")`);
        }

        const enemy = world.getNearestEntityWhere(bot, e => mc.isHostile(e), 12);
        if (enemy && bot.health <= 8)
            add('flee', `Run away from the ${enemy.name} (health is ${Math.round(bot.health)}/20, one or two more hits could kill the bot)` + (enemy.name === 'phantom' ? '; phantoms fly and follow, so running rarely escapes them' : ''), '!moveAway(16)');

        const pos = bot.entity.position;
        let roofed = false;
        for (let i = 2; i < 48; i++) {
            const b = bot.blockAt(pos.offset(0, i, 0));
            if (b && b.boundingBox !== 'empty') { roofed = true; break; }
        }
        if (roofed && pos.y < 50)
            add('go_to_surface', 'Climb/dig back up to the surface (bot is underground)', '!goToSurface');

        const last = this._lastCommand(history);
        // hard rule: never offer "keep working" while starving; Jev tends to favour task progress
        if (last && last.succeeded && REPEATABLE.some(c => last.command.startsWith(c)) && !(bot.food <= 6 && opts.eat)) {
            // tell Jev how far along the goal is; without it, it can't tell "keep going" from "done"
            const item = last.command.match(/\(\s*["']([a-z_]+)["']/)?.[1];
            const have = item ? bot.inventory.items().filter(i => i.name === item).reduce((n, i) => n + i.count, 0) : null;
            const goal = this.agent.self_prompter.isActive() ? this.agent.self_prompter.prompt : null;
            let question = `Is running the same command again (${last.command}) the right next step toward the goal?`;
            if (item && have !== null) question += ` The inventory now has ${have} ${item}${goal ? `; the goal is "${goal}"` : ''}.`;
            add('repeat_last', null, last.command, { question });
        }

        opts.ask_planner = { description: 'None of the other options fits; a full LLM planner must decide (new or multi-step goals, talking to players, anything unclear)' };
        return opts;
    }

    _nearestBedDistance() {
        const bot = this.agent.bot;
        const beds = world.getNearestBlocksWhere(bot, b => b.name.endsWith('_bed'), 32, 1);
        if (beds.length === 0) return null;
        const p = beds[0].position || beds[0];
        return Math.round(bot.entity.position.distanceTo(p));
    }

    _lastCommand(history) {
        for (let i = history.length - 1; i >= 0; i--) {
            const m = history[i];
            if (m.role === 'assistant' && /![a-zA-Z]+/.test(m.content)) {
                const command = m.content.slice(m.content.indexOf('!')).trim();
                const result = String(history[i + 1]?.content || '');
                const succeeded = history[i + 1]?.role === 'system' &&
                    !/fail|cannot|can't|not found|don't have|do not have|unable|error|no \S+ nearby|\[WARNING\]/i.test(result);
                return { command, succeeded };
            }
        }
        return null;
    }

    // compact state: Jev is billed per input token, so keep it short
    buildState(history) {
        const bot = this.agent.bot;
        const p = bot.entity.position;
        const t = bot.time?.timeOfDay ?? 0;
        const inv = {};
        for (const it of bot.inventory.items()) inv[it.name] = (inv[it.name] || 0) + it.count;
        const hostiles = [];
        for (const e of Object.values(bot.entities || {})) {
            if (e !== bot.entity && mc.isHostile(e) && e.position.distanceTo(p) < 16)
                hostiles.push(`${e.name} ${Math.round(e.position.distanceTo(p))}m`);
        }
        const recent = history.slice(-6).map(m => `${m.role}: ${String(m.content).replace(/\s+/g, ' ').slice(0, 250)}`);
        return {
            goal: this.agent.self_prompter.isActive() || this.agent.self_prompter.isPaused?.() ? this.agent.self_prompter.prompt : null,
            health: Math.round(bot.health), hunger: bot.food,
            time: t >= 12542 && t < 23460 ? 'night' : 'day',
            position: [Math.round(p.x), Math.round(p.y), Math.round(p.z)],
            current_action: this.agent.isIdle() ? 'idle' : this.agent.actions.currentActionLabel,
            nearby_hostiles: hostiles.slice(0, 5),
            nearest_bed: (() => { const d = this._nearestBedDistance(); return d === null ? 'none within 32 blocks' : `${d} blocks away`; })(),
            inventory: inv,
            memory: this.agent.history.memory?.slice(0, 400) || '',
            recent_conversation: recent,
        };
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
