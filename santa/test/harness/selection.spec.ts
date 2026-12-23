import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Json } from "../../src/harness/grading.js";
import { discover, parseScope, select } from "../../src/harness/selection.js";
import { scratchDirs } from "./santa.js";

const scratch = scratchDirs("comet-discover");

describe("discover", () => {
  it("follows a symlinked directory and lists a dangling *.json link (its read fails loudly later)", () => {
    const root = scratch("tree");
    const vectors = join(root, "vectors");
    mkdirSync(join(vectors, "eval/v6/authored"), { recursive: true });
    writeFileSync(join(vectors, "eval/v6/authored/A.json"), "{}");
    symlinkSync(join(root, "nowhere.json"), join(vectors, "eval/v6/authored/B.json"));
    mkdirSync(join(root, "elsewhere/spec"), { recursive: true });
    writeFileSync(join(root, "elsewhere/spec/C.json"), "{}");
    mkdirSync(join(vectors, "wire/v5"), { recursive: true });
    symlinkSync(join(root, "elsewhere"), join(vectors, "wire/v6"));
    expect(discover(vectors).map((f) => f.rel)).toEqual(["eval/v6/authored/A.json", "eval/v6/authored/B.json", "wire/v6/spec/C.json"]);
  });
});

describe("select", () => {
  it("drops script_rule wire files when scripts is false, independently of activation and kinds", () => {
    const root = scratch("scripts");
    const vectors = join(root, "vectors");
    mkdirSync(join(vectors, "wire/v6/authored"), { recursive: true });
    const plain = "wire/v6/authored/a_plain.json";
    const scriptTrue = "wire/v6/authored/b_script_true.json";
    const scriptFalse = "wire/v6/authored/c_script_false.json";
    const both = "wire/v6/authored/d_both.json";
    writeFileSync(join(vectors, plain), JSON.stringify({ entries: [{ kind: "Box" }] }));
    writeFileSync(join(vectors, scriptTrue), JSON.stringify({ script_rule: true, entries: [{ kind: "Box" }] }));
    writeFileSync(join(vectors, scriptFalse), JSON.stringify({ script_rule: false, entries: [{ kind: "Box" }] }));
    writeFileSync(join(vectors, both), JSON.stringify({
      activation_rule: true, script_rule: true, entries: [{ kind: "Box" }],
    }));
    const all = discover(vectors);
    const cases: [boolean, boolean, string[]][] = [
      [true, true, [plain, scriptTrue, scriptFalse, both]],
      [false, true, [plain, scriptTrue, scriptFalse]],
      [true, false, [plain, scriptFalse]],
      [false, false, [plain, scriptFalse]],
    ];
    for (const [activation, scripts, want] of cases) {
      for (const kinds of [undefined, ["Box"]]) {
        const raw: Json = {
          version: "v6", tiers: ["wire"], activation, scripts, ...(kinds ? { kinds } : {}),
        };
        const got = select(all, vectors, parseScope(raw)).map((f) => f.rel);
        expect(got, `activation=${activation} scripts=${scripts} kinds=${JSON.stringify(kinds)}`).toEqual(want);
      }
      const none = select(all, vectors, parseScope({
        version: "v6", tiers: ["wire"], kinds: ["Constant"], activation, scripts,
      })).map((f) => f.rel);
      expect(none).toEqual([]);
    }
    const evalRel = "eval/v6/authored/e_eval.json";
    const nonBool = "wire/v6/authored/e_non_bool.json";
    mkdirSync(join(vectors, "eval/v6/authored"), { recursive: true });
    writeFileSync(join(vectors, evalRel), JSON.stringify({ script_rule: true, entries: [] }));
    writeFileSync(join(vectors, nonBool), JSON.stringify({ script_rule: "true", entries: [{ kind: "Box" }] }));
    const got = select(discover(vectors), vectors, parseScope({
      version: "v6", tiers: ["eval", "wire"], scripts: false,
    })).map((f) => f.rel);
    expect(got).toEqual([evalRel, plain, scriptFalse, nonBool]);
  });
});
