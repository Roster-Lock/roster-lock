export declare const RUNNER_PARTS: string[];
export declare const RUNNER_DIR: string;
export declare function readRunnerPart(part: string): string;
/** The runner parts joined in RUNNER_PARTS order: what RUNNER_LUA must equal. */
export declare function readRunner(): string;
/** The constant a part's generated file exports, e.g. "prelude.lua" -> "PRELUDE_LUA". */
export declare function partConstName(part: string): string;
