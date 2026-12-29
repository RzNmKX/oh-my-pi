import { isRecord, logger } from "@oh-my-pi/pi-utils";
import type { SessionEntry } from "../../session/session-entries";
import type { ToolSession } from "../../tools";
import { defaultEvalSessionId } from "../session-id";
import { getEvalState } from "../state";

export interface PythonCellEdit {
	old: string;
	new: string;
}

export type PythonCellRunStatus = "running" | "complete" | "error" | "cancelled";
export type PythonCellState =
	| "never"
	| "previous-kernel"
	| "running"
	| "complete"
	| "error"
	| "cancelled"
	| "stale"
	| "dropped";

export interface PythonCellSnapshot {
	id: number;
	code: string;
	title?: string;
	timeout?: number;
	revision: number;
	runCount: number;
	state: PythonCellState;
	output?: string;
	/** The last run was rebuilt from the session journal, which keeps no output. */
	restored?: boolean;
}

export interface PythonCellRunToken {
	cellId: number;
	epoch: number;
	order: number;
	revision: number;
}

type FinishedRunStatus = Exclude<PythonCellRunStatus, "running">;

/**
 * Session custom-entry type journaling stored Python cells. Entries hold source
 * and run status but not output, which the eval tool results already carry.
 */
export const PYTHON_CELL_ENTRY_TYPE = "eval-python-cell";

/** One journaled change; replaying a branch's changes in order rebuilds its cells. */
export type PythonCellChange =
	| { op: "append"; cell: number; code: string; title?: string; timeout?: number }
	| { op: "edit"; cell: number; code: string }
	| { op: "drop"; cell: number }
	| { op: "run"; cell: number; revision: number; status: FinishedRunStatus };

interface JournaledChange {
	entryId: string;
	/** Read from disk: validated when applied. */
	change: unknown;
}

const FINISHED_RUN_STATUSES: readonly unknown[] = ["complete", "error", "cancelled"] satisfies FinishedRunStatus[];

function isCellIndex(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function isOptional(value: unknown, kind: "string" | "number"): boolean {
	return value === undefined || typeof value === kind;
}

function isPythonCellChange(value: unknown): value is PythonCellChange {
	if (!isRecord(value) || !isCellIndex(value.cell)) return false;
	switch (value.op) {
		case "append":
			return (
				typeof value.code === "string" && isOptional(value.title, "string") && isOptional(value.timeout, "number")
			);
		case "edit":
			return typeof value.code === "string";
		case "drop":
			return true;
		case "run":
			return isCellIndex(value.revision) && FINISHED_RUN_STATUSES.includes(value.status);
		default:
			return false;
	}
}

/** Appends a change to the session journal; returns its entry id. */
type PythonCellJournal = (change: PythonCellChange) => string | undefined;

/** Epoch of runs rebuilt from the journal: always a kernel before the live one. */
const RESTORED_EPOCH = -1;

interface PythonCellRun {
	epoch: number;
	order: number;
	revision: number;
	status: PythonCellRunStatus;
	/** Kernel that executed the run; read when the run finishes, since the first run starts the kernel. */
	kernelId?: string;
	output?: string;
}

interface StoredPythonCell {
	id: number;
	code: string;
	title?: string;
	timeout?: number;
	revision: number;
	runCount: number;
	dropped: boolean;
	lastRun?: PythonCellRun;
}

/**
 * Stable, 1-based Python cells for one session branch. Source survives kernel
 * loss; run provenance does not: a run belongs to the reset epoch and the kernel
 * that executed it, so a reset, crash, or restart marks it `previous-kernel`.
 * With a journal, every change is also recorded in the session so a resumed or
 * re-branched session rebuilds the same cells.
 */
export class PythonCellStore {
	readonly #cells: StoredPythonCell[] = [];
	readonly #currentKernel: () => string | undefined;
	readonly #journal: PythonCellJournal | undefined;
	/** Entry ids of the journaled changes this store holds, in branch order. */
	readonly #entryIds: string[] = [];
	#epoch = 0;
	#nextRunOrder = 1;

	/** `currentKernel` names the live kernel, or `undefined` when none is known alive. */
	constructor(currentKernel: () => string | undefined, journal?: PythonCellJournal) {
		this.#currentKernel = currentKernel;
		this.#journal = journal;
	}

	get epoch(): number {
		return this.#epoch;
	}

	get size(): number {
		return this.#cells.length;
	}

	append(code: string, options: { title?: string; timeout?: number } = {}): PythonCellSnapshot {
		const cell: StoredPythonCell = {
			id: this.#cells.length + 1,
			code,
			title: options.title,
			timeout: options.timeout,
			revision: 1,
			runCount: 0,
			dropped: false,
		};
		this.#cells.push(cell);
		this.#record({
			op: "append",
			cell: cell.id,
			code,
			...(options.title !== undefined ? { title: options.title } : {}),
			...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
		});
		return this.#snapshot(cell, this.#currentKernel());
	}

	/** A cell `run` may execute: dropped cells are refused. */
	get(cellId: number): PythonCellSnapshot {
		return this.#snapshot(this.#requireLiveCell(cellId), this.#currentKernel());
	}

	/** Applies every exact, unique replacement or none of them. */
	edit(cellId: number, edits: readonly PythonCellEdit[]): PythonCellSnapshot {
		if (edits.length === 0) throw new Error("edits must contain at least one exact replacement");
		const cell = this.#requireLiveCell(cellId);
		let code = cell.code;
		for (let i = 0; i < edits.length; i++) {
			const edit = edits[i];
			if (edit.old.length === 0) throw new Error(`edit ${i + 1} old text must not be empty`);
			const first = code.indexOf(edit.old);
			if (first < 0) throw new Error(`edit ${i + 1} old text was not found in Python cell ${cellId}`);
			if (code.indexOf(edit.old, first + 1) >= 0) {
				throw new Error(`edit ${i + 1} old text matches more than once in Python cell ${cellId}`);
			}
			code = `${code.slice(0, first)}${edit.new}${code.slice(first + edit.old.length)}`;
		}
		if (code !== cell.code) {
			cell.code = code;
			cell.revision += 1;
			this.#record({ op: "edit", cell: cell.id, code });
		}
		return this.#snapshot(cell, this.#currentKernel());
	}

	/** Retires a cell: its id stays taken, `replay` skips it, and `run`/`edit` refuse it. */
	drop(cellId: number): PythonCellSnapshot {
		const cell = this.#requireCell(cellId);
		if (!cell.dropped) {
			cell.dropped = true;
			this.#record({ op: "drop", cell: cell.id });
		}
		return this.#snapshot(cell, this.#currentKernel());
	}

	/** The cells a replay of `from`–`through` runs: every cell in the range not dropped. */
	range(from?: number, through?: number): PythonCellSnapshot[] {
		const cells = this.#slice(from, through).filter(cell => cell.state !== "dropped");
		if (cells.length === 0) {
			throw new Error(`Python cells ${from ?? 1}–${through ?? this.#cells.length} are all dropped`);
		}
		return cells;
	}

	beginKernelEpoch(): number {
		this.#epoch += 1;
		return this.#epoch;
	}

	startRun(cellId: number, revision?: number): PythonCellRunToken {
		const cell = this.#requireLiveCell(cellId);
		if (revision !== undefined && revision !== cell.revision) {
			throw new Error(`Python cell ${cellId} changed before execution; list cells first`);
		}
		const token: PythonCellRunToken = {
			cellId,
			epoch: this.#epoch,
			order: this.#nextRunOrder++,
			revision: cell.revision,
		};
		cell.runCount += 1;
		cell.lastRun = { ...token, status: "running" };
		return token;
	}

	finishRun(token: PythonCellRunToken, status: FinishedRunStatus, output?: string): void {
		const cell = this.#requireCell(token.cellId);
		if (cell.lastRun?.order !== token.order) return;
		cell.lastRun.status = status;
		cell.lastRun.kernelId = this.#currentKernel();
		cell.lastRun.output = output;
		this.#record({ op: "run", cell: cell.id, revision: token.revision, status });
	}

	/** Every cell, or the `from`–`through` range when either bound is given; dropped cells included. */
	list(from?: number, through?: number): PythonCellSnapshot[] {
		if (from === undefined && through === undefined) {
			const kernelId = this.#currentKernel();
			return this.#cells.map(cell => this.#snapshot(cell, kernelId));
		}
		return this.#slice(from, through);
	}

	/** Whether this store holds exactly the journaled changes `changes` lists. */
	holds(changes: readonly JournaledChange[]): boolean {
		return (
			changes.length === this.#entryIds.length &&
			changes.every((journaled, i) => journaled.entryId === this.#entryIds[i])
		);
	}

	/**
	 * Rebuilds cells from a branch's journaled changes. Restored runs belong to an
	 * earlier kernel and keep no output. A malformed change, or one that does not
	 * fit the cells built so far, is skipped and logged; it still counts as held.
	 */
	restore(changes: readonly JournaledChange[]): void {
		for (const { entryId, change } of changes) {
			this.#entryIds.push(entryId);
			const problem = this.#apply(change);
			if (problem) logger.warn("eval: skipped a Python cell journal entry", { entryId, problem });
		}
	}

	/** Applies a journaled change without journaling it again; returns why it does not fit, if it does not. */
	#apply(change: unknown): string | undefined {
		if (!isPythonCellChange(change)) return "malformed change";
		if (change.op === "append") {
			if (change.cell !== this.#cells.length + 1) return `append names cell ${change.cell}`;
			this.#cells.push({
				id: change.cell,
				code: change.code,
				title: change.title,
				timeout: change.timeout,
				revision: 1,
				runCount: 0,
				dropped: false,
			});
			return undefined;
		}
		const cell = this.#cells[change.cell - 1];
		if (!cell) return `cell ${change.cell} does not exist`;
		switch (change.op) {
			case "edit":
				cell.code = change.code;
				cell.revision += 1;
				return undefined;
			case "drop":
				cell.dropped = true;
				return undefined;
			case "run":
				cell.runCount += 1;
				cell.lastRun = { epoch: RESTORED_EPOCH, order: 0, revision: change.revision, status: change.status };
				return undefined;
		}
	}

	#record(change: PythonCellChange): void {
		const entryId = this.#journal?.(change);
		if (entryId !== undefined) this.#entryIds.push(entryId);
	}

	#slice(from = 1, through = this.#cells.length): PythonCellSnapshot[] {
		if (this.#cells.length === 0) throw new Error("No stored Python cells");
		this.#requireCell(from);
		this.#requireCell(through);
		if (from > through) throw new Error(`from cell ${from} cannot exceed through cell ${through}`);
		const kernelId = this.#currentKernel();
		return this.#cells.slice(from - 1, through).map(cell => this.#snapshot(cell, kernelId));
	}

	#requireCell(cellId: number): StoredPythonCell {
		if (!Number.isInteger(cellId) || cellId < 1) throw new Error(`Invalid Python cell index: ${cellId}`);
		const cell = this.#cells[cellId - 1];
		if (!cell) throw new Error(`Python cell ${cellId} does not exist; list cells first`);
		return cell;
	}

	#requireLiveCell(cellId: number): StoredPythonCell {
		const cell = this.#requireCell(cellId);
		if (cell.dropped)
			throw new Error(`Python cell ${cellId} was dropped; send its code as a new cell to use it again`);
		return cell;
	}

	#snapshot(cell: StoredPythonCell, kernelId: string | undefined): PythonCellSnapshot {
		return {
			id: cell.id,
			code: cell.code,
			title: cell.title,
			timeout: cell.timeout,
			revision: cell.revision,
			runCount: cell.runCount,
			state: this.#state(cell, kernelId),
			output: cell.lastRun?.output,
			...(cell.lastRun?.epoch === RESTORED_EPOCH ? { restored: true } : {}),
		};
	}

	#state(cell: StoredPythonCell, kernelId: string | undefined): PythonCellState {
		if (cell.dropped) return "dropped";
		const run = cell.lastRun;
		if (!run) return "never";
		if (run.epoch !== this.#epoch) return "previous-kernel";
		if (run.status === "running") return "running";
		if (run.kernelId !== kernelId) return "previous-kernel";
		if (run.revision !== cell.revision) return "stale";
		for (let i = 0; i < cell.id - 1; i++) {
			const earlierRun = this.#cells[i].lastRun;
			if (earlierRun?.epoch === this.#epoch && earlierRun.order > run.order) return "stale";
		}
		return run.status;
	}
}

/** Newest live Python kernel in the session's eval state registry. */
function livePythonKernelId(session: ToolSession): string | undefined {
	const runtimes = getEvalState(session)?.runtimes ?? [];
	for (let i = runtimes.length - 1; i >= 0; i--) {
		const runtime = runtimes[i];
		if (runtime.language === "python" && runtime.alive) return runtime.kernelId;
	}
	return undefined;
}

/**
 * Which agent on a shared journal owns these cells. An advisor writes to its
 * primary's session under its own tool-state id (`<session id>-advisor`), so
 * its cells carry the suffix; the primary's carry none, which keeps them valid
 * when the session is forked to a new id.
 */
function journalOwner(session: ToolSession): string | undefined {
	const toolStateId = session.getSessionId?.();
	const journalId = session.sessionManager?.getSessionId?.();
	if (!toolStateId || !journalId || toolStateId === journalId) return undefined;
	return toolStateId.startsWith(journalId) ? toolStateId.slice(journalId.length) : toolStateId;
}

/** The branch's journaled cell changes for `owner`, in order. */
function journaledChanges(entries: readonly SessionEntry[], owner: string | undefined): JournaledChange[] {
	const changes: JournaledChange[] = [];
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== PYTHON_CELL_ENTRY_TYPE || !isRecord(entry.data)) continue;
		if (entry.data.owner !== owner) continue;
		changes.push({ entryId: entry.id, change: entry.data });
	}
	return changes;
}

/** The session the cells belong to; without a journal it is all that tells sessions apart. */
function cellStoreKey(session: ToolSession): string {
	const sessionId = session.getSessionId?.() ?? session.getEvalSessionId?.() ?? defaultEvalSessionId(session);
	return `${sessionId}\0${session.sessionManager?.branchNavigationRevision ?? ""}`;
}

const cellStores = new WeakMap<ToolSession, { key: string; store: PythonCellStore }>();

/**
 * The cell store for the session's current branch. A `/new`, `/resume`, fork,
 * or rewind changes the branch, so the store is rebuilt from that branch's
 * journal; a session without a journal keeps one in-memory store per session.
 */
export function getPythonCellStore(session: ToolSession): PythonCellStore {
	const key = cellStoreKey(session);
	const sessionManager = session.sessionManager;
	const owner = journalOwner(session);
	const changes = sessionManager ? journaledChanges(sessionManager.getBranch(), owner) : undefined;
	const held = cellStores.get(session);
	if (held && held.key === key && (!changes || held.store.holds(changes))) return held.store;

	const journal: PythonCellJournal | undefined = sessionManager
		? change => {
				// A background cell can settle after a rewind or session switch. Never journal it on the new branch.
				if (key !== cellStoreKey(session)) return undefined;
				return sessionManager.appendCustomEntry(PYTHON_CELL_ENTRY_TYPE, owner ? { ...change, owner } : change);
			}
		: undefined;
	const store = new PythonCellStore(() => livePythonKernelId(session), journal);
	if (changes) store.restore(changes);
	cellStores.set(session, { key, store });
	return store;
}
