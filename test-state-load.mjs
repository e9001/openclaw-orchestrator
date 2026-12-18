// node test-state-load.mjs: state files read at module load must come before nothing they depend on (TDZ guard).
// Fails if any readState(...) call at top level sits above a `const stateFile` / `const STATE_DIR` definition.
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("./server.mjs", import.meta.url), "utf8").split("\n");
const defLine = (re) => src.findIndex((l) => re.test(l));
const sf = defLine(/^(const|let) stateFile\b/), sd = defLine(/^const STATE_DIR\b/);
const reads = src.map((l, i) => (/^(let|const) \w+ = readState\(/.test(l) ? i : -1)).filter((i) => i >= 0);
let fail = 0;
if (sf >= 0 && reads.some((i) => i < sf)) { fail++; console.log(`FAIL stateFile is a const at line ${sf + 1}, read earlier at ${reads.filter((i) => i < sf).map((i) => i + 1)}`); }
if (reads.some((i) => i < sd)) { fail++; console.log("FAIL STATE_DIR defined after a top-level readState"); }
console.log(fail ? "state load: FAIL" : `state load: ok (${reads.length} top-level reads)`);
process.exit(fail ? 1 : 0);
