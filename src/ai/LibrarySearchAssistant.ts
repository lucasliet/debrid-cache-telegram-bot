/** One yes/no question of the decision model; `noul` is its probabilistic answer field. */
export type DecisionQuestion = { type: 'noul'; instructions: string };

/**
 * Request body of a decision model following the System One API. Kept as a type alias (not an interface):
 * the implicit index signature is what makes it pass straight to `env.AI.run`, whose fallback overload
 * takes `Record<string, unknown>`.
 */
export type DecisionInputs = {
	model: string;
	state: string;
	questions: Record<string, DecisionQuestion>;
};

/**
 * The part of the Workers AI binding this module needs, so tests can stand in for it. The runtime types an
 * unlisted model's `run` as `Record<string, unknown>` in and out, so the assistant validates that shape on
 * every answer instead of trusting it. The `worker.ts` boundary adapts the binding with an explicit call,
 * which is what makes the compiler check the match (a bare structural assignment would accept any `run`).
 */
export interface DecisionModelRunner {
	run(model: string, inputs: DecisionInputs): Promise<Record<string, unknown>>;
}

/** Questions a decision model accepts per request. */
const QUESTIONS_PER_REQUEST = 64;

/** Entries considered per search; newer entries come first, with at most three requests. */
export const MAX_CANDIDATES = 3 * QUESTIONS_PER_REQUEST;

/** Longest name sent to the model; release names carry their meaningful part at the start. */
const MAX_NAME_LENGTH = 80;

type Candidate = { name: string; positions: number[] };

const GUIDANCE = [
	'A user is searching their personal media library.',
	'Entries are release names: words separated by dots or underscores, followed by year, resolution, codec and release group.',
	'The request may be in any language and may describe the content instead of naming it',
	'(a translated or abbreviated title, a franchise, a director, a typo).',
	'Each question names one library entry: answer whether the request refers to that entry.',
].join(' ');

export interface LibrarySearchAssistantOptions {
	/** Workers AI model id of a decision model following the System One API, e.g. `@cf/cloudflare/clef`. */
	model: string;
	/** Probability from which an entry is suggested. */
	minProbability: number;
}

/**
 * Uses a Workers AI decision model to find library entries a literal search cannot reach,
 * such as "aquele filme do Nolan sobre a bomba" for `Oppenheimer.2023.2160p.UHD.BluRay.x265`.
 *
 * A decision model answers typed questions with probabilities instead of generating text, so each distinct
 * candidate name becomes one yes/no question. The question itself is stated once, in the state; each question carries only
 * the entry name, so the fixed wording is not paid for 192 times. There is no free-form output to parse,
 * several entries can match at once, and "nothing matches" is simply every probability below the threshold.
 */
export class LibrarySearchAssistant {
	private readonly modelSelector: string;

	/**
	 * @param ai - Workers AI binding
	 * @param options - Model and suggestion threshold
	 */
	constructor(
		private readonly ai: DecisionModelRunner,
		private readonly options: LibrarySearchAssistantOptions,
	) {
		// The request body repeats the model as its bare name: "@cf/cloudflare/clef" -> "clef".
		this.modelSelector = options.model.slice(options.model.lastIndexOf('/') + 1);
	}

	/**
	 * Pick the names the request most likely refers to.
	 * @param query - What the user typed
	 * @param names - Candidate names; only the first `MAX_CANDIDATES` are considered
	 * @returns Positions in `names` of the suggested entries, most probable first
	 * @throws When no request to the model succeeds
	 */
	async suggest(query: string, names: readonly string[]): Promise<number[]> {
		const considered = names.slice(0, MAX_CANDIDATES);
		const byName = new Map<string, Candidate>();
		for (const [position, name] of considered.entries()) {
			// Group full names before shortening them for the model, which can hide distinguishing suffixes.
			const normalized = name.replace(/\s+/g, ' ').trim();
			const candidate = byName.get(normalized);
			if (candidate) candidate.positions.push(position);
			else byName.set(normalized, { name: normalized, positions: [position] });
		}
		const candidates = [...byName.values()];
		if (candidates.length === 0) return [];

		const batches: Promise<Map<number, number>>[] = [];
		for (let start = 0; start < candidates.length; start += QUESTIONS_PER_REQUEST) {
			batches.push(this.evaluate(query, candidates.slice(start, start + QUESTIONS_PER_REQUEST)));
		}

		const outcomes = await Promise.allSettled(batches);
		const answered = outcomes.filter((outcome) => outcome.status === 'fulfilled');
		const failures = outcomes.filter((outcome) => outcome.status === 'rejected');
		// A failed batch only narrows the search; with none answered there is nothing to suggest from.
		if (answered.length === 0) throw failures[0]?.reason ?? new Error('Workers AI request failed without a reason');
		if (answered.length < outcomes.length) console.warn(`[AI] ${failures.length} of ${outcomes.length} requests failed`);

		const scores = answered.flatMap((outcome) => [...outcome.value]);
		const topProbability = scores.reduce<number | undefined>((max, [, probability]) => (max === undefined || probability > max ? probability : max), undefined);
		const ranked = scores.filter(([, probability]) => probability >= this.options.minProbability).sort(([first, a], [second, b]) => b - a || first - second);

		// Logged without the query or the names, to tune the threshold from real usage.
		console.log(
			`[AI] ${ranked.length} of ${considered.length} entries suggested (${scores.length} scored, top probability ${topProbability?.toFixed(2) ?? 'n/a'})`,
		);
		return ranked.map(([position]) => position);
	}

	/**
	 * Ask one request's worth of questions.
	 * @returns Probability that the request refers to each entry, by position
	 */
	private async evaluate(query: string, candidates: readonly Candidate[]): Promise<Map<number, number>> {
		const questions = Object.fromEntries(
			candidates.map(({ name }, index): [string, DecisionQuestion] => [questionId(index), { type: 'noul', instructions: describe(name) }]),
		);

		const output = await this.ai.run(this.options.model, {
			model: this.modelSelector,
			state: `${GUIDANCE}\n\nRequest: ${query}`,
			questions,
		});
		// The declared `Record` is only a promise of the runtime: the binding may answer with null or garbage.
		if (!isRecord(output) || !isRecord(output.answers)) throw new Error('Workers AI answered without "answers"');
		const { answers } = output;

		const probabilities = new Map<number, number>();
		for (const [index, { positions }] of candidates.entries()) {
			const answer = answers[questionId(index)];
			if (!isRecord(answer)) continue;
			const { noul } = answer;
			if (typeof noul !== 'number' || !Number.isFinite(noul)) continue;
			for (const position of positions) probabilities.set(position, noul);
		}
		return probabilities;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}

function questionId(position: number): string {
	return `e${position}`;
}

function describe(name: string): string {
	// By code point: slicing UTF-16 units could leave half an emoji, which is not valid text to send.
	return Array.from(name).slice(0, MAX_NAME_LENGTH).join('');
}
