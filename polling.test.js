"use strict";

const assert = require("node:assert/strict");
const proxyquire = require("proxyquire");
const { getHealth } = require("./lib/health");

function healthChecks(cloud) {
	return getHealth({ cloud, config: cloud.adapter.config, credentialsUnavailable: false }).map(item => item.check);
}

const minute = 60000;
const hour = 60 * minute;
const ok = data => ({ status: 200, data });
const login = () => ok({ LoginData: { ContextKey: "test-session" } });

function failure(status, retryAfter = "") {
	return Object.assign(new Error("request rejected"), {
		response: { status, headers: { "retry-after": retryAfter } },
	});
}

function setup(enablePolling = true) {
	const timers = new Map();
	const calls = [];
	const connections = [];
	const replies = [];
	const request = async (method, options) => {
		calls.push({ method, options });
		const reply = replies.shift();
		if (reply instanceof Error) throw reply;
		return reply ? reply() : method === "login" ? login() : ok([]);
	};
	const axios = Object.assign(options => request("login", options), {
		"@noCallThru": true,
		get: (url, options) => request("get", options),
		post: (url, body, options) => request("post", options),
	});
	const { MelCloudPlatform } = proxyquire("./lib/melcloudPlatform", { axios });
	const platform = new MelCloudPlatform(
		{
			config: { enablePolling, pollingInterval: 1, melCloudLanguage: 4 },
			log: { debug() {}, warn() {}, error() {} },
			setAdapterConnectionState: async value => connections.push(value),
			setTimeout(callback, delay) {
				timers.set(callback, delay);
				return callback;
			},
			clearTimeout: callback => timers.delete(callback),
		},
		{ login: "test", password: "test" },
	);
	function delay() {
		assert.equal(timers.size, 1);
		return [...timers.values()][0];
	}
	async function tick() {
		const next = Date.now() + delay();
		Date.now = () => next;
		const callback = [...timers.keys()][0];
		timers.delete(callback);
		await callback();
	}
	return { platform, timers, calls, connections, replies, delay, tick };
}

describe("MELCloud polling and session recovery", () => {
	const realNow = Date.now;
	beforeEach(() => {
		Date.now = () => 1800000000000;
	});
	afterEach(() => {
		Date.now = realNow;
	});

	it("waits for the response, prevents overlapping polls and aborts on shutdown", async () => {
		const { platform, timers, calls, replies, connections } = setup();
		/** @type {(value: unknown) => void} */
		let finish = () => assert.fail("Device request did not start");
		replies.push(
			login,
			() =>
				new Promise(resolve => {
					finish = resolve;
				}),
		);
		const pending = platform.runCycle();
		await new Promise(resolve => setImmediate(resolve));
		await platform.runCycle();
		assert.equal(calls.length, 2);
		assert.equal(timers.size, 0);
		assert.ok(calls.every(call => call.options.timeout === 30000));
		platform.stopPolling();
		assert.ok(calls.every(call => call.options.signal.aborted));
		finish(ok([]));
		await pending;
		assert.deepEqual(connections, []);
		assert.equal(timers.size, 0);
	});

	it("backs off after failed startup and resets the delay after success", async () => {
		const { platform, replies, delay, tick, connections } = setup();
		replies.push(...Array(4).fill(new Error("offline")));
		await platform.runCycle();
		for (const minutes of [5, 10, 20, 60]) {
			assert.equal(delay(), minutes * minute);
			assert.deepEqual(healthChecks(platform), minutes >= 20 ? ["sessionFailed"] : []);
			await tick();
		}
		assert.deepEqual(healthChecks(platform), []);
		assert.ok(delay() >= 5 * minute && delay() < 5 * minute + 5000);
		replies.push(new Error("offline"));
		await tick();
		assert.equal(delay(), 5 * minute);
		await tick();
		assert.deepEqual(connections, [true, false, true]);
	});

	it("keeps polling timers and request cancellation separate in the same process", async () => {
		const first = setup();
		const second = setup();
		// Use a single loaded platform class as in a compact-mode process.
		const other = new first.platform.constructor(second.platform.adapter, { login: "second", password: "test" });
		await Promise.all([first.platform.runCycle(), other.runCycle()]);
		assert.equal(first.timers.size, 1);
		assert.equal(second.timers.size, 1);
		first.platform.stopPolling();
		assert.equal(first.timers.size, 0);
		assert.equal(second.timers.size, 1);
		assert.equal(other.abortController.signal.aborted, false);
		await second.tick();
		assert.equal(first.calls.length, 5);
		other.stopPolling();
	});

	it("recovers a failed first device request even with regular polling disabled", async () => {
		const { platform, calls, delay, tick, replies } = setup(false);
		replies.push(login, new Error("offline"));
		await platform.runCycle();
		assert.equal(delay(), 5 * minute);
		await tick();
		assert.deepEqual(
			calls.map(call => call.method),
			["login", "get", "get"],
		);
		assert.equal(delay(), 12 * hour - 5 * minute);
	});

	it("stops automatic retries for invalid credentials and waits an hour for a lockout", async () => {
		const invalid = setup();
		invalid.replies.push(() => ok({ ErrorId: 1 }));
		await invalid.platform.runCycle();
		await invalid.platform.runCycle();
		assert.equal(invalid.calls.length, 1);
		assert.equal(invalid.timers.size, 0);
		assert.deepEqual(healthChecks(invalid.platform), ["loginRejected"]);
		const locked = setup();
		locked.replies.push(() => ok({ ErrorId: 6 }));
		await locked.platform.runCycle();
		assert.equal(locked.delay(), hour);
		assert.deepEqual(healthChecks(locked.platform), ["accountLocked"]);
		await locked.tick();
		assert.deepEqual(healthChecks(locked.platform), []);
	});

	it("reports persistent device refresh failures until the next successful poll", async () => {
		const { platform, tick, replies } = setup();
		await platform.runCycle();
		replies.push(...Array(3).fill(new Error("offline")));
		await tick();
		assert.deepEqual(healthChecks(platform), []);
		await tick();
		await tick();
		assert.deepEqual(healthChecks(platform), ["deviceRefreshFailed"]);
		await tick();
		assert.deepEqual(healthChecks(platform), []);
	});

	it("renews the session without polling and retries a failed renewal", async () => {
		const { platform, replies, delay, tick, calls } = setup(false);
		await platform.runCycle();
		assert.equal(delay(), 12 * hour);
		replies.push(new Error("offline"));
		await tick();
		assert.equal(delay(), 5 * minute);
		await tick();
		assert.deepEqual(
			calls.map(call => call.method),
			["login", "get", "login", "login"],
		);
		assert.equal(delay(), 12 * hour);
	});

	it("honors Retry-After seconds, HTTP dates and the default cooldown across requests", async () => {
		for (const [header, expected] of [
			["900", 15 * minute],
			[new Date(Date.now() + 2 * hour).toUTCString(), 2 * hour],
			["", hour],
		]) {
			const { platform, replies, delay, calls } = setup();
			replies.push(login, failure(429, String(header)));
			await platform.runCycle();
			assert.equal(delay(), expected);
			assert.deepEqual(healthChecks(platform), ["rateLimited"]);
			await assert.rejects(platform.request("test", "{}"));
			assert.equal(calls.length, 2);
		}
	});

	it("reauthenticates after session expiry without replaying a write", async () => {
		const { platform, replies, calls, tick } = setup(false);
		await platform.runCycle();
		replies.push(failure(401));
		await assert.rejects(platform.request("test", "{}"));
		await tick();
		assert.deepEqual(
			calls.map(call => call.method),
			["login", "get", "post", "login"],
		);
	});
});
