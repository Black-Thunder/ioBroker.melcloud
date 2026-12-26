const path = require("path");
const assert = require("node:assert/strict");
const { tests } = require("@iobroker/testing");

// Run integration tests - See https://github.com/ioBroker/testing for a detailed explanation and further options
tests.integration(path.join(__dirname, ".."), {
	defineAdditionalTests({ suite, it }) {
		suite("System health", getHarness => {
			it("reports missing credentials through the controller message box", async function () {
				this.timeout(30000);
				const harness = getHarness();
				await harness.enableSendTo();
				await harness.startAdapterAndWait();
				// The controller sets alive before the adapter has finished initialization.
				for (let attempt = 0; attempt < 20; attempt++) {
					const answer = await new Promise(resolve => {
						harness.sendTo("melcloud.0", "getHealth", { lang: "de" }, resolve);
					});
					assert.ok(Array.isArray(answer));
					if (answer.length) {
						assert.equal(answer[0].check, "credentialsUnavailable");
						assert.equal(answer[0].lens, "config");
						return;
					}
					await new Promise(resolve => setTimeout(resolve, 100));
				}
				assert.fail("Missing configuration finding after startup");
			});
		});
	},
});
