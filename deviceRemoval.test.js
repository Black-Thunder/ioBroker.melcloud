"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const proxyquire = require("proxyquire");

function device(id, type = 0) {
	return { DeviceID: id, Device: { DeviceType: type } };
}

function inventory(...ids) {
	return [{ ID: 1, Structure: { Devices: ids.map(id => device(id)), Floors: [], Areas: [] } }];
}

function setup() {
	const createAdapter = proxyquire("./main", {
		"@iobroker/adapter-core": { "@noCallThru": true, Adapter: EventEmitter },
	});
	const adapter = createAdapter({});
	const deleted = [];
	adapter.namespace = "melcloud.0";
	adapter.config = {};
	adapter.log = { debug() {}, error() {}, warn() {} };
	adapter.setAdapterConnectionState = async () => {};
	adapter.clearTimeout = () => {};
	adapter.setTimeout = () => 1;
	adapter.currentKnownDeviceIDs = [123];
	adapter.deleteMelDevice = async id => {
		await new Promise(resolve => setImmediate(resolve));
		deleted.push(id);
	};
	/** @type {{ "@noCallThru": true, get: () => Promise<{status: number, data: unknown}> }} */
	const axios = { "@noCallThru": true, get: async () => ({ status: 200, data: inventory(1234) }) };
	const { MelCloudPlatform } = proxyquire("./lib/melcloudPlatform", { axios });
	const platform = new MelCloudPlatform(adapter, {});
	/** @param {unknown} [data] Simulated response, including malformed data or transport errors. */
	const refresh = (data = inventory(1234)) => {
		axios.get = async () => {
			if (data instanceof Error) throw data;
			return { status: 200, data };
		};
		platform.CreateAndSaveDevices = async (devices, complete) => {
			for (const item of devices) {
				item.CreateAndSave = async () => {};
				item.UpdateDeviceData = async () => {};
			}
			await MelCloudPlatform.prototype.CreateAndSaveDevices.call(platform, devices, complete);
		};
		platform.contextKey = "test";
		platform.renewAt = Infinity;
		platform.nextPoll = 0;
		platform.retryAt = 0;
		return platform.runCycle();
	};
	return { adapter, platform, deleted, refresh };
}

describe("MELCloud device removal", () => {
	it("matches exact IDs and removes descendants before their parent", async () => {
		const { adapter, deleted } = setup();
		delete adapter.deleteMelDevice;
		adapter.currentKnownDeviceIDs = [];
		adapter.getAdapterObjectsAsync = async () => ({
			"melcloud.0.devices.123": {},
			"melcloud.0.devices.123.info": {},
			"melcloud.0.devices.123.info.power": {},
			"melcloud.0.devices.1234.info": {},
			"melcloud.0.devices.99other": {},
			"melcloud.1.devices.123.info": {},
		});
		adapter.delObjectAsync = async id => deleted.push(id);
		await adapter.saveKnownDeviceIDs();
		assert.deepEqual(adapter.currentKnownDeviceIDs, [123, 1234]);
		await adapter.deleteMelDevice(123);
		assert.deepEqual(deleted, ["devices.123.info.power", "devices.123.info", "devices.123"]);
	});

	it("waits for three consecutive absences, tracks new devices and awaits deletion", async () => {
		const { adapter, refresh, deleted } = setup();
		await refresh();
		await refresh();
		assert.deepEqual(deleted, []);
		await refresh();
		assert.deepEqual(deleted, [123]);
		assert.deepEqual(adapter.currentKnownDeviceIDs, [1234]);
		for (let i = 0; i < 3; i++) await refresh(inventory(5));
		assert.deepEqual(deleted, [123, 1234]);
	});

	it("resets the counter on reappearance, failed requests and unsafe snapshots", async () => {
		const { refresh, deleted } = setup();
		const unknown = inventory(1234);
		unknown[0].Structure.Devices.push(device(123, 99));
		for (const data of [
			inventory(123, 1234),
			new Error("offline"),
			null,
			[],
			inventory(),
			inventory(0),
			inventory(1234, 1234),
			[...inventory(1234), {}],
			unknown,
		]) {
			await refresh();
			await refresh();
			await refresh(data);
			assert.deepEqual(deleted, []);
		}
	});

	it("keeps the active list on malformed responses and discovers devices in nested areas", async () => {
		const { adapter, refresh } = setup();
		await refresh([
			{
				ID: 1,
				Structure: {
					Devices: [device(1)],
					Areas: [{ Devices: [device(2, 1)] }],
					Floors: [{ Devices: [], Areas: [{ Devices: [device(123, 3)] }] }],
				},
			},
		]);
		const active = adapter.deviceObjects;
		assert.deepEqual(
			active.map(item => item.id).sort((a, b) => a - b),
			[1, 2, 123],
		);
		await refresh([...inventory(42), { ID: 2, Structure: {} }]);
		assert.equal(adapter.deviceObjects, active);
	});

	it("retains a device after failed removal and ignores responses after shutdown", async () => {
		const { adapter, platform, refresh, deleted } = setup();
		const remove = adapter.deleteMelDevice;
		adapter.deleteMelDevice = async () => {
			throw new Error("failed");
		};
		await refresh();
		await refresh();
		await refresh();
		assert.ok(adapter.currentKnownDeviceIDs.includes(123));
		adapter.deleteMelDevice = remove;
		await refresh();
		await refresh();
		const pending = refresh();
		platform.stopPolling();
		await pending;
		assert.deepEqual(deleted, []);
	});
});
