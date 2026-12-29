import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { pythonBackend } from "@oh-my-pi/pi-coding-agent/eval";
import type { ExecutorBackendResult } from "@oh-my-pi/pi-coding-agent/eval/backend";
import { PYTHON_CELL_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/eval/py/cell-store";
import { disposeAllKernelSessions } from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import { getEvalState } from "@oh-my-pi/pi-coding-agent/eval/state";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { TempDir } from "@oh-my-pi/pi-utils";

function makeSession(): ToolSession {
	const evalSessionId = `eval-cells-${crypto.randomUUID()}`;
	return {
		cwd: process.cwd(),
		hasUI: false,
		settings: Settings.isolated(),
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		getEvalSessionId: () => evalSessionId,
	};
}

function echoResult(code: string): ExecutorBackendResult {
	return {
		output: code,
		exitCode: 0,
		cancelled: false,
		truncated: false,
		artifactId: undefined,
		totalLines: 1,
		totalBytes: Buffer.byteLength(code),
		outputLines: 1,
		outputBytes: Buffer.byteLength(code),
		displayOutputs: [],
	};
}

/** Backend that echoes each cell's source as its output, recording what ran. */
function echoBackend(): Array<{ code: string; reset: boolean | undefined }> {
	const executions: Array<{ code: string; reset: boolean | undefined }> = [];
	vi.spyOn(pythonBackend, "checkAvailability").mockResolvedValue({ ok: true });
	vi.spyOn(pythonBackend, "execute").mockImplementation(async (code, options) => {
		executions.push({ code, reset: options.reset });
		return echoResult(code);
	});
	return executions;
}

async function listCells(
	tool: EvalTool,
	filter: { cell?: number; from?: number; through?: number } = {},
): Promise<string> {
	const listed = await tool.execute(`list-${crypto.randomUUID()}`, { action: "list", language: "py", ...filter });
	return listed.content.find(block => block.type === "text")?.text ?? "";
}

/** A session journaled to a real session file, as the interactive agent runs. */
function makeJournaledSession(cwd: string, sessionManager: SessionManager): ToolSession {
	const evalSessionId = `eval-cells-${crypto.randomUUID()}`;
	return {
		cwd,
		hasUI: false,
		settings: Settings.isolated(),
		sessionManager,
		getSessionFile: () => sessionManager.getSessionFile() ?? null,
		getSessionId: () => sessionManager.getSessionId(),
		getSessionSpawns: () => null,
		getEvalSessionId: () => evalSessionId,
	};
}

function cellJournal(sessionManager: SessionManager): unknown[] {
	return sessionManager
		.getBranch()
		.flatMap(entry => (entry.type === "custom" && entry.customType === PYTHON_CELL_ENTRY_TYPE ? [entry.data] : []));
}

describe("EvalTool Python cells", () => {
	afterEach(() => vi.restoreAllMocks());

	it("stores ordinary calls and reruns a cell without source, ignoring unused fields", async () => {
		const executions = echoBackend();
		const tool = new EvalTool(makeSession());

		await tool.execute("cell-1", { language: "py", code: "value = 1", title: "setup" });
		await tool.execute("cell-2", { language: "py", code: "value += 1" });
		// Strict providers send every key; fields the action does not use are ignored.
		await tool.execute("run-1", {
			action: "run",
			language: "py",
			cell: 1,
			code: "this must not execute",
			from: 0,
			through: 0,
			edits: [{ old: "value = 1", new: "value = 99" }],
		});
		const listed = await tool.execute("list", {
			action: "list",
			language: "py",
			code: "this must not execute",
			cell: 0,
			from: 0,
			through: 0,
			edits: [{ old: "value = 1", new: "value = 99" }],
		});
		const text = listed.content.find(block => block.type === "text")?.text ?? "";

		expect(executions.map(execution => execution.code)).toEqual(["value = 1", "value += 1", "value = 1"]);
		expect(text).toContain(
			"--- cell 1 [complete; revision 1; runs 2] · setup ---\nvalue = 1\n--- output ---\nvalue = 1",
		);
		// Cell 1 ran after cell 2, so cell 2's output no longer reflects the kernel.
		expect(text).toContain("--- cell 2 [stale; revision 1; runs 1] ---\nvalue += 1\n--- output ---\nvalue += 1");
	});

	it("accepts strict-provider sentinels on a new cell and stores it", async () => {
		const executions = echoBackend();
		const tool = new EvalTool(makeSession());

		await tool.execute("cell-1", {
			action: "execute",
			language: "py",
			code: "value = 1",
			cell: 0,
			edits: [],
			from: 0,
			through: 0,
		});

		expect(executions.map(execution => execution.code)).toEqual(["value = 1"]);
		expect(await listCells(tool)).toContain("--- cell 1 [complete; revision 1; runs 1] ---\nvalue = 1");
	});

	it("edits transactionally with unique exact replacements and runs the revised source", async () => {
		const executions = echoBackend();
		const tool = new EvalTool(makeSession());

		await tool.execute("cell-1", { language: "py", code: "value = 1\nprint(value)" });
		await expect(
			tool.execute("bad-edit", {
				action: "edit",
				language: "py",
				cell: 1,
				edits: [
					{ old: "value = 1", new: "value = 2" },
					{ old: "missing", new: "unused" },
				],
			}),
		).rejects.toThrow("edit 2 old text was not found in Python cell 1");
		await expect(
			tool.execute("ambiguous-edit", {
				action: "edit",
				language: "py",
				cell: 1,
				edits: [{ old: "value", new: "other" }],
			}),
		).rejects.toThrow("edit 1 old text matches more than once in Python cell 1");
		await tool.execute("good-edit", {
			action: "edit",
			language: "py",
			cell: 1,
			edits: [{ old: "value = 1", new: "value = 2" }],
		});
		const text = await listCells(tool);

		expect(executions.map(execution => execution.code)).toEqual([
			"value = 1\nprint(value)",
			"value = 2\nprint(value)",
		]);
		expect(text).toContain("--- cell 1 [complete; revision 2; runs 2] ---\nvalue = 2\nprint(value)");
		expect(text).not.toContain("unused");
		expect(text).not.toContain("other");
	});

	it("replays a range in order and resets only before its first cell", async () => {
		const executions = echoBackend();
		const tool = new EvalTool(makeSession());

		await tool.execute("cell-1", { language: "py", code: "a = 1" });
		await tool.execute("cell-2", { language: "py", code: "b = a + 1" });
		await tool.execute("cell-3", { language: "py", code: "c = b + 1" });
		await tool.execute("replay", { action: "replay", language: "py", from: 2, through: 3, reset: true });
		const text = await listCells(tool);

		expect(executions.slice(-2)).toEqual([
			{ code: "b = a + 1", reset: true },
			{ code: "c = b + 1", reset: false },
		]);
		expect(text).toContain("--- cell 1 [previous-kernel; revision 1; runs 1] ---");
		expect(text).toContain("--- cell 2 [complete; revision 1; runs 2] ---");
		expect(text).toContain("--- cell 3 [complete; revision 1; runs 2] ---");
	});

	it("rejects stored-cell actions that miss their required fields or target JavaScript", async () => {
		const executions = echoBackend();
		const tool = new EvalTool(makeSession());

		await expect(tool.execute("run", { action: "run", language: "py", cell: 0 })).rejects.toThrow(
			'"cell" is required for action "run"',
		);
		await expect(tool.execute("edit", { action: "edit", language: "py", cell: 1, edits: [] })).rejects.toThrow(
			'"cell" and "edits" are required for action "edit"',
		);
		await expect(tool.execute("js", { action: "list", language: "js" })).rejects.toThrow(
			'action "list" requires language "py"',
		);
		await expect(tool.execute("missing", { action: "run", language: "py", cell: 1 })).rejects.toThrow(
			"Python cell 1 does not exist; list cells first",
		);
		await expect(tool.execute("new", { language: "py" })).rejects.toThrow('"code" is required for a new eval cell');
		expect(executions).toEqual([]);
		expect(await listCells(tool)).toBe("No stored Python cells (kernel epoch 0).");
	});

	it("drops a cell so replay skips it and run and edit refuse it", async () => {
		const executions = echoBackend();
		const tool = new EvalTool(makeSession());

		await tool.execute("cell-1", { language: "py", code: "a = 1" });
		await tool.execute("cell-2", { language: "py", code: "a = 'dead end'" });
		await tool.execute("cell-3", { language: "py", code: "b = a + 1" });
		await expect(tool.execute("drop-0", { action: "drop", language: "py", cell: 0 })).rejects.toThrow(
			'"cell" is required for action "drop"',
		);
		const dropped = await tool.execute("drop-2", { action: "drop", language: "py", cell: 2 });
		expect(dropped.content.find(block => block.type === "text")?.text).toBe(
			"Dropped Python cell 2; replay skips it, and run and edit refuse it.",
		);
		await tool.execute("replay", { action: "replay", language: "py", reset: true });

		expect(executions.slice(-2)).toEqual([
			{ code: "a = 1", reset: true },
			{ code: "b = a + 1", reset: false },
		]);
		await expect(tool.execute("run-2", { action: "run", language: "py", cell: 2 })).rejects.toThrow(
			"Python cell 2 was dropped; send its code as a new cell to use it again",
		);
		await expect(
			tool.execute("edit-2", { action: "edit", language: "py", cell: 2, edits: [{ old: "dead", new: "live" }] }),
		).rejects.toThrow("Python cell 2 was dropped");
		await expect(tool.execute("replay-2", { action: "replay", language: "py", from: 2, through: 2 })).rejects.toThrow(
			"Python cells 2–2 are all dropped",
		);
		// A full list keeps the dropped cell's number but not its source.
		const full = await listCells(tool);
		expect(full).toContain("--- cell 2 [dropped; revision 1; runs 1] ---\n\n--- cell 3");
		expect(full).not.toContain("dead end");
		// Naming the cell shows its source, so it can be resent.
		expect(await listCells(tool, { cell: 2 })).toContain(
			"--- cell 2 [dropped; revision 1; runs 1] ---\na = 'dead end'\n--- output ---\na = 'dead end'",
		);
		expect(executions).toHaveLength(5);
	});

	it("rejects overlapping matches without revising or running the cell", async () => {
		const executions = echoBackend();
		const tool = new EvalTool(makeSession());
		await tool.execute("new", { language: "py", code: "s = 'aaa'" });
		await expect(
			tool.execute("ambiguous", { action: "edit", language: "py", cell: 1, edits: [{ old: "aa", new: "b" }] }),
		).rejects.toThrow("matches more than once");
		expect(executions).toHaveLength(1);
		expect(await listCells(tool)).toContain("revision 1; runs 1");
	});

	it("replays as one call, retaining media and logs through the first failure", async () => {
		const tool = new EvalTool(makeSession());
		const executions: string[] = [];
		vi.spyOn(pythonBackend, "checkAvailability").mockResolvedValue({ ok: true });
		vi.spyOn(pythonBackend, "execute").mockImplementation(async (code, options) => {
			executions.push(code);
			options.onMedia?.(`${code}.svg`);
			options.onChunk(`${code}\n`);
			const result = echoResult(code);
			result.displayOutputs.push({ type: "status", event: { op: "log", message: `log ${code}` } });
			if (code === "second") result.exitCode = 1;
			return result;
		});
		for (const code of ["first", "second", "third"]) await tool.execute(code, { language: "py", code });
		const replay = await tool.execute("replay", { language: "py", action: "replay", reset: true });
		expect(executions).toEqual(["first", "second", "third", "first", "second"]);
		expect(replay.isError).toBe(true);
		expect(replay.details?.cells?.map(cell => cell.status)).toEqual(["complete", "error", "pending"]);
		expect(replay.details?.mediaPaths).toEqual(["first.svg", "second.svg"]);
		const text = replay.content.find(block => block.type === "text")?.text;
		expect(text).toContain("log first");
		expect(text).toContain("log second");
		const listed = await listCells(tool);
		expect(listed).toContain("cell 2 [error; revision 1; runs 2]");
		expect(listed).toContain("cell 3 [previous-kernel; revision 1; runs 1]");
	});

	it("runs stored calls only at dispatch, never through stream speculation", async () => {
		const executions = echoBackend();
		const tool = new EvalTool(makeSession());
		// Eval no longer opts in to the agent's speculative stream API, even for new source.
		expect("speculation" in tool).toBe(false);
		await tool.execute("new", { language: "py", code: "a = 1" });
		const args = { language: "py", action: "run", cell: 1, code: "ignored" } as const;
		expect(tool.formatApprovalDetails(args).join("\n")).toContain("rerun Python cell 1");
		expect(tool.intent(args)).toBe("rerunning Python cell 1");
		await tool.execute("run", args);
		expect(executions.map(item => item.code)).toEqual(["a = 1", "a = 1"]);
	});

	it("lists one cell or a range", async () => {
		echoBackend();
		const tool = new EvalTool(makeSession());

		await tool.execute("cell-1", { language: "py", code: "a = 1" });
		await tool.execute("cell-2", { language: "py", code: "b = 2" });
		await tool.execute("cell-3", { language: "py", code: "c = 3" });

		const one = await listCells(tool, { cell: 2, from: 0, through: 0 });
		expect(one.startsWith("Python cell 2 of 3 (kernel epoch 0):\n")).toBe(true);
		expect(one).toContain("b = 2");
		expect(one).not.toContain("a = 1");
		expect(one).not.toContain("c = 3");

		const range = await listCells(tool, { cell: 0, from: 2 });
		expect(range.startsWith("Python cells 2–3 of 3 (kernel epoch 0):\n")).toBe(true);
		expect(range).not.toContain("a = 1");
		expect(range).toContain("c = 3");

		await expect(listCells(tool, { cell: 4 })).rejects.toThrow("Python cell 4 does not exist; list cells first");
		await expect(listCells(tool, { from: 3, through: 2 })).rejects.toThrow(
			"from cell 3 cannot exceed through cell 2",
		);
	});
});

describe("EvalTool Python cells in a session journal", () => {
	let tempDir: TempDir;
	const managers: SessionManager[] = [];

	beforeEach(() => {
		tempDir = TempDir.createSync("@eval-cells-");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const manager of managers.splice(0)) await manager.close();
		await tempDir.remove();
	});

	function openManager(): SessionManager {
		const manager = SessionManager.create(tempDir.path(), tempDir.path());
		managers.push(manager);
		return manager;
	}

	it("re-reads a loaded script and keeps the literal command in the journal", async () => {
		const executions = echoBackend();
		const manager = openManager();
		const tool = new EvalTool(makeJournaledSession(tempDir.path(), manager));
		const path = `${tempDir.path()}/setup.py`;
		await Bun.write(path, "x = 1");
		await tool.execute("load", { language: "py", code: "%load setup.py" });
		await Bun.write(path, "x = 2");
		await tool.execute("run", { language: "py", action: "run", cell: 1 });
		expect(executions.map(item => item.code)).toEqual(["x = 1", "x = 2"]);
		expect(await listCells(tool)).toContain("%load setup.py\n--- output ---\nx = 2");
	});

	it("keeps each session's cells across /new and switching back", async () => {
		const executions = echoBackend();
		const manager = openManager();
		await manager.ensureOnDisk();
		const tool = new EvalTool(makeJournaledSession(tempDir.path(), manager));

		await tool.execute("cell-1", { language: "py", code: "a = 1", title: "setup" });
		await tool.execute("cell-2", { language: "py", code: "b = 2" });
		await tool.execute("edit-2", { action: "edit", language: "py", cell: 2, edits: [{ old: "2", new: "3" }] });
		await tool.execute("drop-1", { action: "drop", language: "py", cell: 1 });
		const firstFile = manager.getSessionFile();
		if (!firstFile) throw new Error("session file was not created");

		await manager.newSession();
		expect(await listCells(tool)).toBe("No stored Python cells (kernel epoch 0).");
		await tool.execute("other-1", { language: "py", code: "other = 1" });

		await manager.setSessionFile(firstFile);
		const restored = await listCells(tool);
		expect(restored).toContain("--- cell 1 [dropped; revision 1; runs 1] · setup ---");
		expect(restored).toContain(
			"--- cell 2 [previous-kernel; revision 2; runs 2] ---\nb = 3\n--- output ---\n(output not kept across a resume or branch switch)",
		);
		expect(restored).not.toContain("other = 1");
		expect(executions.map(execution => execution.code)).toEqual(["a = 1", "b = 2", "b = 3", "other = 1"]);
	});

	it("rebuilds cells from the session file after a restart and reruns the stored revision", async () => {
		const executions = echoBackend();
		const before = openManager();
		await before.ensureOnDisk();
		const firstTool = new EvalTool(makeJournaledSession(tempDir.path(), before));
		await firstTool.execute("cell-1", { language: "py", code: "limit = 10" });
		await firstTool.execute("edit-1", {
			action: "edit",
			language: "py",
			cell: 1,
			edits: [{ old: "10", new: "50" }],
		});
		const sessionFile = before.getSessionFile();
		if (!sessionFile) throw new Error("session file was not created");
		await before.flush();
		await before.close();
		managers.splice(managers.indexOf(before), 1);

		const after = openManager();
		await after.setSessionFile(sessionFile);
		const tool = new EvalTool(makeJournaledSession(tempDir.path(), after));
		expect(await listCells(tool)).toContain("--- cell 1 [previous-kernel; revision 2; runs 2] ---\nlimit = 50");

		await tool.execute("run-1", { action: "run", language: "py", cell: 1 });
		await tool.execute("cell-2", { language: "py", code: "print(limit)" });

		expect(executions.map(execution => execution.code)).toEqual([
			"limit = 10",
			"limit = 50",
			"limit = 50",
			"print(limit)",
		]);
		const listed = await listCells(tool);
		expect(listed).toContain("--- cell 1 [complete; revision 2; runs 3] ---\nlimit = 50\n--- output ---\nlimit = 50");
		expect(listed).toContain("--- cell 2 [complete; revision 1; runs 1] ---\nprint(limit)");
	});

	it("forgets cells added after the point a session rewinds to", async () => {
		echoBackend();
		const manager = openManager();
		await manager.ensureOnDisk();
		const tool = new EvalTool(makeJournaledSession(tempDir.path(), manager));

		await tool.execute("cell-1", { language: "py", code: "a = 1" });
		const rewindTo = manager.getLeafId();
		if (!rewindTo) throw new Error("no leaf after the first cell");
		await tool.execute("cell-2", { language: "py", code: "abandoned = True" });

		manager.branch(rewindTo);
		await tool.execute("cell-2b", { language: "py", code: "b = 2" });
		const listed = await listCells(tool);

		expect(listed).toContain("--- cell 1 [previous-kernel; revision 1; runs 1] ---\na = 1");
		expect(listed).toContain("--- cell 2 [complete; revision 1; runs 1] ---\nb = 2");
		expect(listed).not.toContain("abandoned");
	});

	it("keeps an advisor's cells apart from the primary's on a shared journal", async () => {
		echoBackend();
		const manager = openManager();
		await manager.ensureOnDisk();
		const primary = makeJournaledSession(tempDir.path(), manager);
		const advisor: ToolSession = { ...primary, getSessionId: () => `${manager.getSessionId()}-advisor` };
		const primaryTool = new EvalTool(primary);
		const advisorTool = new EvalTool(advisor);

		await primaryTool.execute("primary-1", { language: "py", code: "primary = 1" });
		await advisorTool.execute("advisor-1", { language: "py", code: "advisor = 1" });

		expect(await listCells(primaryTool)).not.toContain("advisor = 1");
		expect(await listCells(advisorTool)).toContain("--- cell 1 [complete; revision 1; runs 1] ---\nadvisor = 1");
		expect(cellJournal(manager)).toEqual([
			{ op: "append", cell: 1, code: "primary = 1" },
			{ op: "run", cell: 1, revision: 1, status: "complete" },
			{ op: "append", cell: 1, code: "advisor = 1", owner: "-advisor" },
			{ op: "run", cell: 1, revision: 1, status: "complete", owner: "-advisor" },
		]);
	});

	it("skips a malformed journal entry without losing live run state", async () => {
		echoBackend();
		const manager = openManager();
		await manager.ensureOnDisk();
		manager.appendCustomEntry(PYTHON_CELL_ENTRY_TYPE, { op: "edit", cell: 1, code: "orphan edit" });
		const tool = new EvalTool(makeJournaledSession(tempDir.path(), manager));

		await tool.execute("cell-1", { language: "py", code: "a = 1" });
		await tool.execute("cell-2", { language: "py", code: "b = 2" });

		const listed = await listCells(tool);
		expect(listed).toContain("--- cell 1 [complete; revision 1; runs 1] ---\na = 1\n--- output ---\na = 1");
		expect(listed).not.toContain("orphan edit");
	});
});

describe("EvalTool Python cell kernel provenance", () => {
	afterEach(async () => {
		await disposeAllKernelSessions();
	});

	it("rebuilds the live namespace from edited cells after reset, skipping dropped side effects", async () => {
		const tool = new EvalTool(makeSession());
		await tool.execute("setup", { language: "py", code: "items = [1]" });
		await tool.execute("unused", { language: "py", code: "items.append(2)" });
		await tool.execute("show", { language: "py", code: "print(sum(items))" });
		await tool.execute("edit", {
			action: "edit",
			language: "py",
			cell: 1,
			edits: [{ old: "[1]", new: "[40, 2]" }],
		});
		await tool.execute("drop", { action: "drop", language: "py", cell: 2 });
		const replay = await tool.execute("restore", { action: "replay", language: "py", reset: true });
		expect(replay.details?.cells?.map(cell => cell.output)).toEqual(["", "42"]);
		const next = await tool.execute("check", { language: "py", code: "print(len(items))" });
		expect(next.details?.cells?.[0].output).toBe("2");
	}, 120_000);

	it("marks runs from a killed kernel as previous-kernel and reruns stored source in the new kernel", async () => {
		const session = makeSession();
		const tool = new EvalTool(session);

		const first = await tool.execute("cell-1", {
			language: "py",
			code: "import os\nprint('pid', os.getpid())",
			timeout: 60,
		});
		const pid = Number(/pid (\d+)/.exec(first.content.find(block => block.type === "text")?.text ?? "")?.[1]);
		expect(Number.isInteger(pid)).toBe(true);
		expect(pid).not.toBe(process.pid);
		expect(await listCells(tool)).toContain("--- cell 1 [complete; revision 1; runs 1] ---");

		// The kernel's death is a real OS event; poll the host registry until it records it.
		process.kill(pid, "SIGKILL");
		const deadline = Date.now() + 15_000;
		while (getEvalState(session)?.runtimes.some(runtime => runtime.language === "python" && runtime.alive)) {
			if (Date.now() > deadline) throw new Error(`host never saw Python kernel ${pid} die`);
			await Bun.sleep(20);
		}
		expect(await listCells(tool)).toContain("--- cell 1 [previous-kernel; revision 1; runs 1] ---");

		const rerun = await tool.execute("run-1", { action: "run", language: "py", cell: 1, timeout: 60 });
		const rerunPid = Number(/pid (\d+)/.exec(rerun.content.find(block => block.type === "text")?.text ?? "")?.[1]);
		expect(rerunPid).not.toBe(pid);
		expect(await listCells(tool)).toContain("--- cell 1 [complete; revision 1; runs 2] ---");
	}, 120_000);
});
