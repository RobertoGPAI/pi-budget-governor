/**
 * Budget Governor for the pi coding agent (https://pi.dev).
 *
 * Port of the ADK BudgetGovernorPlugin from the overshoot-governor project
 * (https://github.com/RobertoGPAI/overshoot-governor) to pi's extension API.
 * Same Meadows leverage points, different anchor points:
 *
 * - Hard enforcement (#8, strengthen the balancing loop): pi cannot
 *   short-circuit an LLM call the way an ADK before_model_callback can, so
 *   admission control moves to the `tool_call` gate: every tool call commits
 *   the session to at least one more model turn, and the governor blocks it
 *   (`{ block: true, reason }`) when that next turn no longer fits the
 *   ordinary budget. A blocked call returns the denial text to the model --
 *   the same "land with what you have, or appeal once" semantics as ADK.
 *   `ctx.abort()` is the backstop once actual spend crosses the full budget.
 *
 * - Reserve/settle: `turn_start` reserves last-input-floor + p90(output)
 *   against the ledger; `turn_end` settles with `message.usage` actuals and
 *   feeds the estimator. Reservation denials flip the session into
 *   finalization: the completion reserve is released for landing turns while
 *   the tool gate keeps refusing new work.
 *
 * - Information flow (#6, the meter in the hallway): the standing rules and
 *   mission ride the system prompt; the live budget line is appended to every
 *   tool result the model sees; the human gets a footer meter via
 *   ctx.ui.setStatus.
 *
 * - Voice (#5): a denial is contestable. A line 'APPEAL: <reason tied to the
 *   mission>' in the model's reply arms a one-shot appeal; the desk grants it
 *   as a priority reservation into the appeal tranche -- never the completion
 *   reserve. Rationed per session, every ruling logged to the session via
 *   appendEntry (audit trail survives the conversation).
 *
 * Config: PI_GOVERNOR_BUDGET (tokens, default 150000),
 * PI_GOVERNOR_RESERVE (default 0.10), PI_GOVERNOR_APPEAL (default 0.05),
 * PI_GOVERNOR_MISSION (default: first user prompt of the session).
 * At runtime: /governor [status|budget <n>|mission <text>|reset].
 *
 * Install: pi install git:github.com/RobertoGPAI/pi-budget-governor
 * Or one-off: pi -e extensions/governor.ts "your task"
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const APPEAL_MARKER = "APPEAL:";

const DENIAL_TEXT =
	"[BUDGET GOVERNOR] This tool call was not admitted: the projected token " +
	"cost of continuing exceeds the remaining budget. Wrap up with the " +
	"information you already have and deliver the mission result now. Do not " +
	"start new tool calls. Right of appeal: if THIS call is on the critical " +
	"path to the overall mission, put a single line '" +
	APPEAL_MARKER +
	" <one-line reason tied to the mission>' in your reply and retry the call " +
	"once. Appeals are logged and rationed.";

// ---------------------------------------------------------------------------
// AtomicLedger (port of src/governor/ledger.py). JS is single-threaded and
// these methods never await between check and commit, so admission stays
// atomic without a lock even while pi executes tools in parallel.
// ---------------------------------------------------------------------------

interface Reservation {
	amount: number;
	settled: boolean;
}

class Ledger {
	budget: number;
	reserveFraction: number;
	appealFraction: number;
	spent = 0;
	committed = 0;
	finalizing = false;
	admitted = 0;
	denied = 0;
	costUsd = 0;

	constructor(budget: number, reserveFraction = 0.1, appealFraction = 0.05) {
		this.budget = budget;
		this.reserveFraction = reserveFraction;
		this.appealFraction = appealFraction;
	}

	get overshoot(): number {
		return Math.max(0, this.spent - this.budget);
	}

	get usableBudget(): number {
		if (this.finalizing) return this.budget;
		return Math.floor(this.budget * (1 - this.reserveFraction - this.appealFraction));
	}

	get priorityBudget(): number {
		if (this.finalizing) return this.budget;
		return Math.floor(this.budget * (1 - this.reserveFraction));
	}

	get available(): number {
		return this.usableBudget - this.spent - this.committed;
	}

	get priorityAvailable(): number {
		return this.priorityBudget - this.spent - this.committed;
	}

	beginFinalization(): void {
		this.finalizing = true;
	}

	tryReserve(estimate: number, priority = false): Reservation | null {
		const headroom = priority ? this.priorityAvailable : this.available;
		if (estimate > headroom) {
			this.denied += 1;
			return null;
		}
		this.committed += estimate;
		this.admitted += 1;
		return { amount: estimate, settled: false };
	}

	settle(reservation: Reservation, actual: number): void {
		if (!reservation.settled) {
			this.committed -= reservation.amount;
			reservation.settled = true;
		}
		this.spent += actual;
	}

	cancel(reservation: Reservation): void {
		this.settle(reservation, 0);
	}
}

// ---------------------------------------------------------------------------
// OutputEstimator (port of src/governor/estimator.py): rolling p90 of actual
// output tokens, fed at settle time. The input side is deterministic in
// spirit but pi only reveals it at settle, so the previous turn's total
// serves as the floor for the next turn's input.
// ---------------------------------------------------------------------------

class OutputEstimator {
	private history: number[] = [];
	constructor(
		private prior = 1024,
		private quantile = 0.9,
		private window = 50,
		private minSamples = 5,
	) {}

	predict(): number {
		if (this.history.length < this.minSamples) return this.prior;
		const ordered = [...this.history].sort((a, b) => a - b);
		const idx = Math.min(ordered.length - 1, Math.floor(this.quantile * ordered.length));
		return ordered[idx];
	}

	update(actual: number): void {
		this.history.push(actual);
		if (this.history.length > this.window) this.history.shift();
	}
}

// ---------------------------------------------------------------------------
// AppealsDesk (port of src/governor/appeals.py): non-empty justification +
// per-session ration. The LLM arbiter (judge.py) is not ported: a pi
// extension has no budgeted side-channel to the model, so the desk stays
// mechanical -- see README, "Known gaps".
// ---------------------------------------------------------------------------

interface AppealRecord {
	estimate: number;
	justification: string;
	granted: boolean;
}

class AppealsDesk {
	log: AppealRecord[] = [];
	private grants = 0;

	constructor(
		private ledger: Ledger,
		private maxGrants = 2,
	) {}

	get granted(): number {
		return this.log.filter((r) => r.granted).length;
	}

	get refused(): number {
		return this.log.filter((r) => !r.granted).length;
	}

	appeal(estimate: number, justification: string): Reservation | null {
		justification = (justification || "").trim();
		if (!justification || this.grants >= this.maxGrants) {
			this.log.push({ estimate, justification, granted: false });
			return null;
		}
		const reservation = this.ledger.tryReserve(estimate, true);
		if (reservation) this.grants += 1;
		this.log.push({ estimate, justification, granted: reservation !== null });
		return reservation;
	}
}

// ---------------------------------------------------------------------------
// Helpers over pi's loosely-typed payloads.
// ---------------------------------------------------------------------------

function usageTokens(usage: any): { total: number; output: number; costUsd: number } {
	if (!usage) return { total: 0, output: 0, costUsd: 0 };
	const input = usage.input ?? 0;
	const output = usage.output ?? 0;
	const cache = (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
	return {
		total: input + output + cache || usage.totalTokens || 0,
		output,
		costUsd: usage.cost?.total ?? 0,
	};
}

function messageText(message: any): string {
	const content = message?.content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((block: any) => (typeof block === "string" ? block : (block?.text ?? "")))
			.join("\n");
	}
	return "";
}

/** Line-anchored on purpose: DENIAL_TEXT quotes the marker mid-sentence and
 * quoting the rules must not count as invoking them. */
function extractAppeal(text: string): string | null {
	for (const raw of text.split("\n")) {
		const line = raw.trim();
		if (line.startsWith(APPEAL_MARKER)) return line.slice(APPEAL_MARKER.length).trim();
	}
	return null;
}

// ---------------------------------------------------------------------------
// The extension.
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
	const budget = Number(process.env.PI_GOVERNOR_BUDGET ?? 150_000);
	const reserveFraction = Number(process.env.PI_GOVERNOR_RESERVE ?? 0.1);
	const appealFraction = Number(process.env.PI_GOVERNOR_APPEAL ?? 0.05);

	let ledger = new Ledger(budget, reserveFraction, appealFraction);
	let desk = new AppealsDesk(ledger);
	const estimator = new OutputEstimator();

	let mission: string | null = process.env.PI_GOVERNOR_MISSION ?? null;
	let currentReservation: Reservation | null = null;
	let priorityCredit: Reservation | null = null; // a granted appeal, held for the next turn
	let lastTurnTotal = 0; // floor for the next turn's input tokens
	let pendingAppeal: string | null = null; // armed by an APPEAL: line, one shot
	let aborted = false;

	const nextTurnEstimate = () => lastTurnTotal + estimator.predict();

	const meterLine = () =>
		`[BUDGET GOVERNOR] Live budget state: ${ledger.available} tokens available, ` +
		`${ledger.committed} committed to in-flight calls, ${ledger.spent} already ` +
		`spent of ${ledger.budget}${ledger.finalizing ? " (FINALIZING: land the mission now)" : ""}. ` +
		"Be economical: prefer short answers and avoid speculative tool calls.";

	const report = () =>
		`budget=${ledger.budget} spent=${ledger.spent} committed=${ledger.committed} ` +
		`available=${ledger.available} overshoot=${ledger.overshoot} ` +
		`admitted=${ledger.admitted} denied=${ledger.denied} ` +
		`appeals_granted=${desk.granted} appeals_refused=${desk.refused} ` +
		`cost_usd=${ledger.costUsd.toFixed(4)}`;

	const audit = (kind: string, data: Record<string, unknown>) => {
		try {
			pi.appendEntry("governor-audit", { kind, at: new Date().toISOString(), ...data });
		} catch {
			// audit must never take the mission down with it
		}
	};

	const showMeter = (ctx: any) => {
		if (!ctx?.hasUI) return;
		const width = 20;
		const used = Math.min(1, ledger.spent / ledger.budget);
		const bar = "#".repeat(Math.round(used * width)).padEnd(width, "-");
		ctx.ui.setStatus(
			"governor",
			`⛽ [${bar}] ${ledger.spent}/${ledger.budget}` +
				`${ledger.finalizing ? " FINAL" : ""}${ledger.denied ? ` denials:${ledger.denied}` : ""}`,
		);
	};

	// --- #6: standing rules + mission ride the system prompt -----------------
	pi.on("before_agent_start", async (event: any) => {
		if (!mission && event.prompt) mission = String(event.prompt).slice(0, 500);
		const missionLine = mission
			? `Overall mission (the goal your restraint must serve): ${mission}. `
			: "";
		return {
			systemPrompt:
				event.systemPrompt +
				"\n\n[BUDGET GOVERNOR] " +
				missionLine +
				`You operate under a hard token budget of ${ledger.budget}. Every tool ` +
				"result carries the live budget state. Be economical: prefer short " +
				"answers, avoid speculative tool calls, and forgo any action that does " +
				"not serve the mission. If a critical tool call is denied, you may " +
				`appeal once with a line '${APPEAL_MARKER} <reason tied to the mission>'.`,
		};
	});

	// --- reserve at turn start; hard-stop backstop ---------------------------
	pi.on("turn_start", async (_event: any, ctx: any) => {
		if (ledger.spent >= ledger.budget && !aborted) {
			// The wall, reached: no tranche left to land in. Abort is pi's only
			// true short-circuit; everything before this line tries to make it
			// unnecessary.
			aborted = true;
			audit("hard_stop", { report: report() });
			if (ctx?.hasUI) ctx.ui.notify("[governor] Budget exhausted -- hard stop.", "error");
			ctx.abort();
			return;
		}
		const estimate = nextTurnEstimate();
		if (priorityCredit) {
			// An appeal granted at the tool gate already reserved this turn's
			// cost from the appeal tranche; consume it instead of re-admitting.
			currentReservation = priorityCredit;
			priorityCredit = null;
		} else {
			currentReservation = ledger.tryReserve(estimate);
		}
		if (!currentReservation && pendingAppeal) {
			currentReservation = desk.appeal(estimate, pendingAppeal);
			audit("appeal_ruling", {
				scope: "turn",
				justification: pendingAppeal,
				granted: currentReservation !== null,
			});
			pendingAppeal = null;
		}
		if (!currentReservation && !ledger.finalizing) {
			// pi cannot refuse the model call itself, so a denied turn opens
			// finalization: the completion reserve pays for landing turns while
			// the tool gate below refuses new work.
			ledger.beginFinalization();
			audit("finalization", { estimate, report: report() });
			currentReservation = ledger.tryReserve(estimate);
		}
		showMeter(ctx);
	});

	// --- settle with actuals, feed the estimator -----------------------------
	pi.on("turn_end", async (event: any, ctx: any) => {
		const { total, output, costUsd } = usageTokens(event.message?.usage);
		if (currentReservation) {
			ledger.settle(currentReservation, total || currentReservation.amount);
			currentReservation = null;
		} else if (total) {
			ledger.spent += total; // unreserved turn (finalization overflow): still billed
		}
		if (total) lastTurnTotal = total;
		if (output) estimator.update(output);
		ledger.costUsd += costUsd;

		const appeal = extractAppeal(messageText(event.message));
		if (appeal) {
			pendingAppeal = appeal;
			audit("appeal_filed", { justification: appeal });
		}
		showMeter(ctx);
	});

	// --- #8: the admission gate. A tool call is a commitment to another turn.
	pi.on("tool_call", async (event: any, ctx: any) => {
		const estimate = nextTurnEstimate();
		if (estimate <= ledger.available) return; // admitted, nothing to do

		if (pendingAppeal) {
			const justification = pendingAppeal;
			pendingAppeal = null; // one shot, spent win or lose
			const reservation = desk.appeal(estimate, justification);
			audit("appeal_ruling", {
				scope: "tool",
				tool: event.toolName,
				justification,
				granted: reservation !== null,
			});
			if (reservation) {
				// The grant admits exactly this call's follow-up turn into the
				// appeal tranche -- the completion reserve stays protected.
				priorityCredit = reservation;
				return;
			}
		}

		audit("denial", { tool: event.toolName, estimate, available: ledger.available });
		showMeter(ctx);
		return { block: true, reason: DENIAL_TEXT };
	});

	// --- #6: the meter in the hallway rides every tool result ----------------
	pi.on("tool_result", async (event: any) => {
		const content = Array.isArray(event.content) ? event.content : [];
		return {
			content: [...content, { type: "text", text: meterLine() }],
			details: event.details,
			isError: event.isError,
		};
	});

	// --- final report ---------------------------------------------------------
	pi.on("agent_end", async (_event: any, ctx: any) => {
		if (currentReservation) {
			ledger.cancel(currentReservation);
			currentReservation = null;
		}
		if (priorityCredit) {
			ledger.cancel(priorityCredit);
			priorityCredit = null;
		}
		audit("report", { report: report() });
		if (ctx?.hasUI) ctx.ui.notify(`[governor] ${report()}`, ledger.overshoot ? "warning" : "info");
		showMeter(ctx);
	});

	// --- operator surface -------------------------------------------------------
	pi.registerCommand("governor", {
		description: "Budget governor: status | budget <tokens> | mission <text> | reset",
		handler: async (args: string, ctx: any) => {
			const [verb, ...rest] = (args ?? "").trim().split(/\s+/);
			if (verb === "budget" && rest[0]) {
				ledger.budget = Number(rest[0]);
				audit("budget_changed", { budget: ledger.budget });
			} else if (verb === "mission" && rest.length) {
				mission = rest.join(" ");
				audit("mission_changed", { mission });
			} else if (verb === "reset") {
				ledger = new Ledger(budget, reserveFraction, appealFraction);
				desk = new AppealsDesk(ledger);
				lastTurnTotal = 0;
				pendingAppeal = null;
				priorityCredit = null;
				currentReservation = null;
				aborted = false;
				audit("reset", {});
			}
			if (ctx?.hasUI) ctx.ui.notify(`[governor] ${report()}`, "info");
			else console.log(`[governor] ${report()}`);
			showMeter(ctx);
		},
	});
}
