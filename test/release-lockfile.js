const assert = require("node:assert/strict");
const releaseLockfile = require("../scripts/release-lockfile");
const config = require("../.releaseconfig.json");

describe("Release lockfile", () => {
	const previous = { version: "2.0.1", dependencies: { example: "^1.0.0" } };
	const current = { ...previous, version: "3.0.0" };
	const adapter = { common: { version: current.version } };
	const lock = {
		version: previous.version,
		packages: {
			"": previous,
			"node_modules/example": { version: "2.0.1", optional: true, peer: true, os: ["linux"] },
		},
	};
	const original = JSON.stringify(lock, null, 2) + "\n";
	const run = (mode, actual) => releaseLockfile(mode, previous, lock, current, adapter, actual);

	it("disables npm install and enables both release hooks", () => {
		assert.equal(config.updateLockfile, false);
		assert.equal(config.exec.before_commit, "node scripts/release-lockfile.js update");
		assert.equal(config.exec.commit, "node scripts/release-lockfile.js verify");
	});

	for (const eol of ["\n", "\r\n"]) {
		it(`preserves optional dependencies and ${JSON.stringify(eol)} line endings`, () => {
			const input = original.replaceAll("\n", eol);
			const result = run("update", input);
			assert.equal(result, input.replace("2.0.1", "3.0.0").replace("2.0.1", "3.0.0"));
			assert.equal(run("verify", result), result);
		});
	}

	it("rejects removed optional packages before and after review", () => {
		for (const mode of ["update", "verify"]) {
			const changed = JSON.parse(mode === "update" ? original : run("update", original));
			delete changed.packages["node_modules/example"];
			assert.throws(() => run(mode, JSON.stringify(changed, null, 2) + "\n"), /Unexpected/);
		}
	});

	it("rejects stale versions and unrelated manifest edits", () => {
		assert.throws(() => run("verify", original), /Unexpected/);
		assert.throws(
			() => releaseLockfile("update", previous, lock, current, { common: previous }, original),
			/matching/,
		);
		const changed = { ...current, dependencies: {} };
		assert.throws(() => releaseLockfile("update", previous, lock, changed, adapter, original), /separately/);
	});
});
