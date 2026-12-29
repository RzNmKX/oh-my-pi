import { expect, test } from "bun:test";
import { type PaintEnvironment, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { type EvalArgs, evalPresenter } from "../../../src/ui/tools/eval";
import { ToolCall } from "../../../src/ui/transcript/tool-block";
import { plainToolRows } from "./screens";

test("names the changed files a cell lists no card for", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	const call = new ToolCall({
		id: "cell",
		name: "eval",
		presenter: evalPresenter,
		args: { language: "py", code: "shutil.rmtree('build')" },
	});
	call.updateResult(
		{
			content: [{ type: "text", text: "(no output)" }],
			details: {
				cells: [{ index: 0, code: "shutil.rmtree('build')", output: "", status: "complete" }],
				changesOmitted: 1,
			},
		},
		false,
	);
	expect(plainToolRows(call, env).join("\n")).toContain("+1 more file changed");
});

test("a cell backgrounded while running stops spinning once its call returns", () => {
	const theme = loadThemeSync("dark");
	const base = staticEnvironment(theme);
	// The backend keeps its animation tick alive for as long as painters read the clock.
	let clockReads = 0;
	const env: PaintEnvironment = {
		...base,
		clock: smooth => {
			clockReads++;
			return base.clock(smooth);
		},
	};
	const code = "await build()";
	const call = new ToolCall({ id: "cell", name: "eval", presenter: evalPresenter, args: { language: "js", code } });
	call.setExecutionStarted();
	const cells = [{ index: 0, code, language: "js", output: "", status: "running" }];
	const still = `${theme.symbols.symbol("status.running")} running`;

	call.updateResult({ content: [{ type: "text", text: "" }], details: { cells } }, true);
	expect(plainToolRows(call, env).join("\n")).not.toContain(still);
	expect(clockReads).toBeGreaterThan(0);

	clockReads = 0;
	call.updateResult(
		{
			content: [{ type: "text", text: "Backgrounded as build-1" }],
			details: { cells, async: { state: "running", jobId: "build-1", type: "eval" } },
		},
		false,
	);
	const rows = plainToolRows(call, env).join("\n");
	expect(rows).toContain(still);
	expect(rows).toContain("Backgrounded: build-1");
	expect(clockReads).toBe(0);
});

const pending = { expanded: false, isPartial: true, argsComplete: false, executionStarted: false };
const env = staticEnvironment(loadThemeSync("dark"));
const cases: Array<[EvalArgs, string]> = [
	[{ action: "run", language: "py", cell: 2 }, "Rerun Python cell 2"],
	[
		{
			action: "edit",
			language: "py",
			cell: 2,
			edits: [
				{ old: "limit = 10", new: "limit = 20" },
				{ old: "offset = 0", new: "offset = 20" },
			],
		},
		"Edit and rerun Python cell 2 (2 replacements)",
	],
	[{ action: "replay", language: "py", from: 1, through: 3, reset: true }, "Replay Python cells 1-3 after reset"],
	[{ action: "replay", language: "py" }, "Replay Python cells 1-latest"],
	// Strict providers send `0` for unset indexes.
	[{ action: "replay", language: "py", from: 0, through: 0 }, "Replay Python cells 1-latest"],
	[{ action: "drop", language: "py", cell: 3 }, "Drop Python cell 3"],
	[{ action: "list", language: "py" }, "List stored Python cells"],
	[{ action: "list", language: "py", cell: 0, from: 0, through: 0 }, "List stored Python cells"],
	[{ action: "list", language: "py", cell: 2 }, "List stored Python cell 2"],
	[{ action: "list", language: "py", from: 2 }, "List stored Python cells 2-latest"],
];

for (const [args, label] of cases) {
	test(`names "${label}" in terminal and native eval previews`, () => {
		const input = { ...args, code: "ignored provider filler" };
		const call = new ToolCall({ id: "cell", name: "eval", presenter: evalPresenter, args: input });
		const rows = plainToolRows(call, env).join("\n");
		expect(rows).toContain(label);
		expect(rows).not.toContain(input.code);
		expect(evalPresenter.call?.(input, pending)?.head?.title).toBe(label);
	});
}

test("keeps the placeholder until a new cell's source arrives", () => {
	const args = { action: "execute", language: "py" } as const;
	const call = new ToolCall({ id: "cell", name: "eval", presenter: evalPresenter, args });
	expect(plainToolRows(call, env).join("\n")).toContain("…");
	expect(evalPresenter.call?.(args, pending)?.head?.title).toBe("Eval");
});
