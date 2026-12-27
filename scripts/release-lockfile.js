const { execFileSync } = require("node:child_process");
const { readFileSync, writeFileSync } = require("node:fs");
const { isDeepStrictEqual } = require("node:util");

function readCommitted(file) {
	return JSON.parse(execFileSync("git", ["show", `HEAD:${file}`], { encoding: "utf8" }));
}

function releaseLockfile(mode, previous, lock, current, adapter, actual) {
	if (mode !== "update" && mode !== "verify") {
		throw new Error("Expected update or verify");
	}
	if (lock.version !== previous.version || lock.packages[""].version !== previous.version) {
		throw new Error("Committed package and lockfile versions disagree");
	}
	if (!current.version || current.version === previous.version || current.version !== adapter.common.version) {
		throw new Error("Expected matching new package and adapter versions");
	}
	if (!isDeepStrictEqual(current, { ...previous, version: current.version })) {
		throw new Error("Commit package.json changes separately before releasing");
	}

	// Compare the entire lockfile, including optional packages absent on this platform.
	const eol = actual.includes("\r\n") ? "\r\n" : "\n";
	const serialize = data => `${JSON.stringify(data, null, 2)}\n`.replaceAll("\n", eol);
	const original = serialize(lock);
	const updated = structuredClone(lock);
	updated.version = current.version;
	updated.packages[""].version = current.version;
	const expected = serialize(updated);
	if (mode === "update" && actual === original) {
		return expected;
	}
	if (actual !== expected) {
		throw new Error("Unexpected package-lock.json changes. Only the two release versions may change.");
	}
	return expected;
}

if (require.main === module) {
	const actual = readFileSync("package-lock.json", "utf8");
	const expected = releaseLockfile(
		process.argv[2],
		readCommitted("package.json"),
		readCommitted("package-lock.json"),
		JSON.parse(readFileSync("package.json", "utf8")),
		JSON.parse(readFileSync("io-package.json", "utf8")),
		actual,
	);
	if (expected !== actual) {
		writeFileSync("package-lock.json", expected);
	}
}

module.exports = releaseLockfile;
