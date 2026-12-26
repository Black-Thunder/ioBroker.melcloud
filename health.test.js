"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const proxyquire = require("proxyquire");
const findings = require("./lib/healthMessages.json");

describe("MELCloud system health", () => {
	it("returns localized, bounded findings with stable check names", () => {
		assert.equal(require("./io-package.json").common.supportedMessages.health, true);
		for (const [check, finding] of Object.entries(findings)) {
			assert.match(check, /^[a-zA-Z0-9_-]{1,64}$/);
			assert.ok(["error", "warning", "info"].includes(finding.severity));
			for (const lang of ["en", "de", "ru", "pt", "nl", "fr", "it", "es", "pl", "uk", "zh-cn"]) {
				assert.ok(finding.title[lang].trim().length > 0 && finding.title[lang].length <= 120);
				assert.ok(finding.message[lang].trim().length > 0 && finding.message[lang].length <= 500);
			}
		}
	});

	it("answers only getHealth callbacks without contacting MELCloud or exposing secrets", async () => {
		const create = proxyquire("./main", {
			"@iobroker/adapter-core": { "@noCallThru": true, Adapter: EventEmitter },
		});
		const adapter = create({});
		adapter.config = { melCloudPassword: "PRIVATE_VALUE" };
		adapter.log = { warn() {} };
		adapter.setAdapterConnectionState = async () => {};
		const answers = [];
		adapter.sendTo = (...args) => answers.push(args);
		const request = { command: "getHealth", from: "system.adapter.admin.0", callback: { id: 1 } };
		adapter.emit("message", { ...request, command: "other" });
		adapter.emit("message", { ...request, callback: undefined });
		adapter.emit("message", request);
		assert.equal(answers.length, 1);
		assert.deepEqual(answers[0], [request.from, request.command, [], request.callback]);
		adapter.config.ignoreSslErrors = true;
		await adapter.onCredentialChange(null);
		adapter.emit("message", request);
		assert.deepEqual(
			answers[1][2].map(item => item.check),
			["tlsVerificationDisabled", "credentialsUnavailable"],
		);
		adapter.credentialsUnavailable = false;
		adapter.cloud = { invalidCredentials: true, contextKey: "PRIVATE_VALUE", request: () => assert.fail() };
		adapter.emit("message", request);
		assert.equal(answers[2][2][1].check, "loginRejected");
		assert.doesNotMatch(JSON.stringify(answers), /PRIVATE_VALUE/);
	});
});
