"use strict";

const assert = require("node:assert/strict");
const proxyquire = require("proxyquire");
const { describeError } = require("./lib/safeLog");

describe("MELCloud log privacy", () => {
	const marker = "PRIVATE_TEST_VALUE";

	async function login(request) {
		const messages = [];
		const record = message => messages.push(message);
		const { MelCloudPlatform } = proxyquire("./lib/melcloudPlatform", {
			axios: Object.assign(request, { "@noCallThru": true }),
		});
		const platform = new MelCloudPlatform(
			{
				config: { melCloudLanguage: 4 },
				log: { debug: record, error: record, info: record, warn: record, silly: record },
				setAdapterConnectionState: async () => {},
				setTimeout: () => 1,
			},
			{ login: marker, password: marker },
		);
		platform.nextPoll = Infinity;
		await platform.runCycle();
		for (const message of messages) {
			assert.equal(typeof message, "string");
			assert.doesNotMatch(message, /PRIVATE_TEST_VALUE/);
		}
		return { platform, log: messages.join("\n") };
	}

	it("keeps the session key for requests without logging the login response", async () => {
		const { platform, log } = await login(async () => ({
			status: 200,
			statusText: marker,
			data: { LoginData: { ContextKey: marker, Email: marker } },
		}));
		assert.equal(platform.contextKey, marker);
		assert.match(log, /login successful/i);
	});

	it("reports a rejected login without echoing server text", async () => {
		const { log } = await login(async () => ({
			status: 200,
			data: { ErrorId: 99, ErrorMessage: marker },
		}));
		assert.match(log, /error code: 99/);
	});

	it("retains HTTP status without exposing the Axios error or headers", async () => {
		const { log } = await login(async () => {
			throw Object.assign(new Error(marker), {
				config: { headers: { "X-MitsContextKey": marker }, data: marker },
				response: { status: 429, data: marker },
			});
		});
		assert.match(log, /HTTP 429/);
	});

	it("only accepts known network codes and numeric HTTP statuses", () => {
		assert.equal(describeError({ code: "ETIMEDOUT", message: marker }), "ETIMEDOUT");
		assert.equal(describeError({ code: marker, response: { status: marker } }), "unknown error");
		assert.equal(describeError(null), "unknown error");
	});

	it("keeps names, query parameters and report payloads out of device logs", async () => {
		const messages = [];
		const record = msg => messages.push(msg);
		const adapter = { log: { debug: record, error: record, silly: record }, setTimeout: () => 1 };

		const data = { FromDate: "2026-01-01", ToDate: "2026-01-02", name: marker };
		const request = async () => ({ status: 200, statusText: marker, data });
		const platform = { contextKey: marker, request };
		const Base = require("./lib/melcloudBaseDevice");
		const device = new Base(adapter, platform, 0);
		device.buildingId = 987654321;
		device.name = marker;
		await device.getDeviceInfo();
		assert.equal(device.airInfo, data);

		const { MelCloudDevice } = require("./lib/melcloudAtaDevice");
		const ata = new MelCloudDevice(adapter, platform);
		ata.name = marker;
		ata.buildPowerConsumptionReportRequestBody = async () => ({
			DeviceId: 1,
			FromDate: data.FromDate,
			ToDate: data.ToDate,
			UseCurrency: false,
			privateField: marker,
		});
		ata.UpdateReportData = async () => {};
		await ata.getPowerConsumptionReport();
		assert.equal(ata.rawPowerConsumptionReportData, data);
		assert.doesNotMatch(messages.join("\n"), /PRIVATE_TEST_VALUE|987654321/);
	});
});
