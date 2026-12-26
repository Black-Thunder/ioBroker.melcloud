"use strict";

const findings = require("./healthMessages.json");

// Admin already checks info.connection and device reachability. Only report
// actionable causes here, using the last regular requests of this instance.
function getHealth({ config, credentialsUnavailable, cloud }) {
	const checks = [];
	if (config.ignoreSslErrors) {
		checks.push("tlsVerificationDisabled");
	}
	const now = Date.now();
	if (credentialsUnavailable) {
		checks.push("credentialsUnavailable");
	} else if (cloud?.invalidCredentials) {
		checks.push("loginRejected");
	} else if (cloud?.accountLockedUntil > now) {
		checks.push("accountLocked");
	} else if (cloud?.blockedUntil > now) {
		checks.push("rateLimited");
	} else if (cloud && !cloud.isConnected && cloud.retryCounter >= 3) {
		checks.push(cloud.contextKey ? "deviceRefreshFailed" : "sessionFailed");
	}
	return checks.map(check => ({ check, ...findings[check] }));
}

module.exports = { getHealth };
