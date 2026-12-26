"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const proxyquire = require("proxyquire");

function setup(type = "Ata") {
	const createAdapter = proxyquire("./main", {
		"@iobroker/adapter-core": { "@noCallThru": true, Adapter: EventEmitter },
	});
	const adapter = createAdapter({});
	const writes = [];
	const requests = [];
	adapter.namespace = "melcloud.0";
	adapter.log = { debug() {}, error() {}, warn() {}, silly() {} };
	adapter.setTimeout = () => 1;
	adapter.setState = adapter.setStateChangedAsync = async (id, value, ack) => {
		if (!id.includes(".info.")) writes.push([id, value, ack]);
	};
	const http = {
		/** @returns {Promise<{status: number, data: unknown}>} */
		get: async () => ({ status: 200, data: { Power: false } }),
		post: async (url, body) => {
			requests.push(url);
			return { status: 200, data: JSON.parse(body) };
		},
	};
	const axios = { "@noCallThru": true, default: http };
	const Base = proxyquire("./lib/melcloudBaseDevice", { axios });
	const { MelCloudDevice } = proxyquire(`./lib/melcloud${type}Device`, {
		"./melcloudBaseDevice": Base,
		axios,
	});
	const device = new MelCloudDevice(adapter, {});
	device.id = 42;
	device.power = false;
	adapter.deviceObjects = [device];
	const send = (option, val, ack = false) =>
		adapter.onStateChange(`melcloud.0.devices.42.control.${option}`, { val, ack });
	return { send, adapter, device, http, writes, requests };
}

describe("MELCloud command acknowledgements", () => {
	for (const type of ["Ata", "Atw", "Erv"]) {
		it(`acknowledges identical ${type} values, ignores feedback and serializes changes`, async () => {
			const { send, writes, requests } = setup(type);
			await send("power", false, true);
			assert.deepEqual(writes, []);
			await send("power", false);
			assert.deepEqual(requests, []);
			await Promise.all([send("power", true), send("power", false)]);
			assert.equal(requests.length, 2);
			assert.deepEqual(
				writes,
				[false, true, false].map(value => ["devices.42.control.power", value, true]),
			);
		});
	}

	it("restores the latest GET after a failed POST and retries an identical command", async () => {
		const { device, http, send, writes } = setup();
		device.targetTemp = 20;
		const data = { SetTemperature: 21 };
		http.get = async () => ({ status: 200, data });
		let attempts = 0;
		http.post = async () => {
			if (++attempts === 1) throw new Error("offline");
			return { status: 200, data: { SetTemperature: 22 } };
		};
		await send("targetTemp", 23);
		assert.equal(data.SetTemperature, 21);
		await send("targetTemp", 23);
		assert.equal(attempts, 2);
		assert.deepEqual(writes, [
			["devices.42.control.targetTemp", 21, true],
			["devices.42.control.targetTemp", 22, true],
		]);
	});

	it("restores a zero-valued ATW mode after a local rejection", async () => {
		const { device, send, writes, requests } = setup("Atw");
		device.canCool = false;
		device.operationModeZone1 = 0;
		await send("operationModeZone1", 3);
		assert.deepEqual(requests, []);
		assert.deepEqual(writes, [["devices.42.control.operationModeZone1", 0, true]]);
	});

	it("never invents feedback for an unavailable device or reuses a deleted value", async () => {
		const { adapter, send, writes } = setup();
		adapter.deviceObjects = [];
		await send("power", false, true);
		await send("power", true);
		await adapter.onStateChange("melcloud.0.devices.42.control.power", null);
		await send("power", true);
		assert.deepEqual(writes, [["devices.42.control.power", false, true]]);
	});

	it("never accepts a rejected or missing confirmation", async () => {
		const { http, send, writes } = setup();
		http.post = async () => ({ status: 200, data: { Success: false, Power: true } });
		await send("power", true);
		http.post = async () => ({ status: 200, data: {} });
		await send("power", true);
		http.get = async () => {
			throw new Error("offline");
		};
		await send("power", true);
		assert.deepEqual(writes, Array(3).fill(["devices.42.control.power", false, true]));
	});

	it("restores the timer state on rejection, without an intermediate acknowledgement", async () => {
		const { http, send, writes } = setup();
		http.get = async () => ({ status: 200, data: { Enabled: false, Seasons: [{ Events: [{}] }] } });
		http.post = async () => ({ status: 200, data: { Success: false } });
		await send("timerToggle", true);
		http.post = async () => ({ status: 200, data: { Success: true } });
		await send("timerToggle", true);
		assert.deepEqual(writes, [
			["devices.42.control.timerToggle", false, true],
			["devices.42.control.timerToggle", true, true],
		]);
	});

	it("resets repeated report triggers even after a failure", async () => {
		const { adapter, device, writes } = setup();
		let calls = 0;
		device.getPowerConsumptionReport = async () => {
			if (++calls === 1) throw new Error("offline");
		};
		const id = "devices.42.reports.getPowerConsumptionReport";
		for (const ack of [false, true, false]) {
			await adapter.onStateChange(`melcloud.0.${id}`, { val: true, ack });
		}
		assert.equal(calls, 2);
		assert.deepEqual(writes, [
			[id, false, true],
			[id, false, true],
		]);
	});
});
