"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const proxyquire = require("proxyquire");

function setup() {
	const listeners = new Map();
	const credentials = {
		getCredentialForm: () => "login",
		getCredentials: async (adapter, id) => ({ values: { login: id, password: "test" } }),
		subscribeCredentials: async (adapter, id, callback) => {
			listeners.set(id, callback);
			return async () => listeners.delete(id);
		},
	};
	// Both instances use the same loaded adapter and platform modules.
	let sessions = 0;
	const axios = Object.assign(
		async () => ({
			status: 200,
			data: { LoginData: { ContextKey: String(++sessions) } },
		}),
		{ "@noCallThru": true, get: async () => ({ status: 200, data: [] }) },
	);
	const platform = proxyquire("./lib/melcloudPlatform", { axios });
	const create = proxyquire("./main", {
		"@iobroker/adapter-core": { "@noCallThru": true, Adapter: EventEmitter, Credentials: credentials },
		"./lib/melcloudPlatform": platform,
	});

	async function start(instance) {
		const adapter = create({ compact: true, compactInstance: instance });
		adapter.namespace = `melcloud.${instance}`;
		adapter.config = {
			melCloudCredentialId: adapter.namespace,
			melCloudLanguage: 4,
			pollingInterval: 5,
			enablePolling: true,
		};
		adapter.log = { debug() {}, info() {}, warn() {}, error() {} };
		adapter.initObjects = async () => {};
		adapter.getAdapterObjectsAsync = async () => ({});
		adapter.subscribeStates = () => {};
		adapter.setStateChangedAsync = async () => {};
		adapter.setForeignState = async () => {};
		adapter.timers = new Set();
		adapter.setTimeout = callback => {
			adapter.timers.add(callback);
			return callback;
		};
		adapter.clearTimeout = callback => adapter.timers.delete(callback);
		adapter.writes = [];
		adapter.setState = async (...args) => adapter.writes.push(args);
		await adapter.onReady();
		return adapter;
	}
	return { start, listeners, credentials, create };
}

describe("MELCloud compact mode", () => {
	it("isolates identical device IDs, credentials, state feedback and shutdown", async () => {
		const { start, listeners } = setup();
		const [a, b] = await Promise.all([start(1), start(10)]);
		const session = b.cloud;
		assert.notEqual(a.cloud.contextKey, session.contextKey);
		assert.equal(listeners.size, 2);
		const path = "devices.42.control.power";
		const command = { val: true, ack: false };
		a.deviceObjects = [{ id: 42, deviceType: 0, power: false }];
		b.deviceObjects = [{ id: 42, deviceType: 0, power: true }];
		await a.onStateChange(`${a.namespace}.${path}`, { val: false, ack: true });
		await b.onStateChange(`${b.namespace}.${path}`, { val: true, ack: true });
		await a.onStateChange(`${b.namespace}.${path}`, command);
		assert.deepEqual(a.writes, []);
		await a.onStateChange(`${a.namespace}.${path}`, { val: false, ack: false });
		assert.deepEqual(a.writes, [[path, false, true]]);
		assert.deepEqual(b.writes, []);

		const first = a.cloud;
		await listeners.get(a.namespace)(a.namespace, { values: { login: "changed", password: "test" } });
		assert.equal(first.abortController.signal.aborted, true);
		assert.equal(a.timers.size, 1);
		assert.equal(b.cloud, session);
		let callbacks = 0;
		a.setAdapterConnectionState = async () => {
			throw new Error("state database unavailable");
		};
		await a.onUnload(() => callbacks++);
		assert.equal(callbacks, 1);
		assert.equal(a.timers.size, 0);
		assert.equal(listeners.has(a.namespace), false);
		assert.equal(listeners.has(b.namespace), true);
		assert.equal(b.timers.size, 1);
		assert.equal(session.abortController.signal.aborted, false);
		await b.onStateChange(`${b.namespace}.${path}`, command);
		assert.deepEqual(b.writes, [[path, true, true]]);
		await b.onUnload(() => callbacks++);
		assert.equal(callbacks, 2);
		assert.equal(listeners.size, 0);
	});

	it("releases a subscription that completes after unload", async () => {
		const { create, credentials, listeners } = setup();
		const adapter = create({ compact: true, compactInstance: 2 });
		adapter.config = { melCloudCredentialId: "test" };
		adapter.log = { debug() {}, error() {} };
		adapter.setAdapterConnectionState = async () => {};
		const subscribe = credentials.subscribeCredentials;
		credentials.subscribeCredentials = async (...args) => {
			await new Promise(resolve => setImmediate(resolve));
			return subscribe(...args);
		};
		const pending = adapter.subscribeToCredentialChanges();
		await adapter.onUnload(() => {});
		await pending;
		assert.equal(listeners.size, 0);
	});

	it("does not publish a late report or reset a new session's button", async () => {
		const { start } = setup();
		const adapter = await start(0);
		adapter.deviceObjects = [
			{
				id: 42,
				getPowerConsumptionReport: async () => {
					await adapter.onCredentialChange(null);
				},
			},
		];
		adapter.UpdateCumulatedReportData = async () => adapter.writes.push("late report");
		await adapter.onStateChange("melcloud.0.reports.getCumulatedPowerConsumptionReport", { val: true, ack: false });
		assert.deepEqual(adapter.writes, []);
		assert.equal(adapter.timers.size, 0);
		await adapter.onUnload(() => {});
	});
});
