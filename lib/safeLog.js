"use strict";

const networkCodes = new Set([
	"ECONNABORTED",
	"ECONNREFUSED",
	"ECONNRESET",
	"ETIMEDOUT",
	"ENOTFOUND",
	"EAI_AGAIN",
	"ENETUNREACH",
	"EHOSTUNREACH",
	"ERR_CANCELED",
	"ERR_NETWORK",
	"CERT_HAS_EXPIRED",
	"UNABLE_TO_VERIFY_LEAF_SIGNATURE",
	"ERR_TLS_CERT_ALTNAME_INVALID",
]);

// Axios messages, config, headers and response bodies may contain credentials.
function describeError(error) {
	const status = error?.response?.status;
	if (Number.isInteger(status) && status >= 100 && status <= 599) {
		return `HTTP ${status}`;
	}
	const code = error?.code;
	return networkCodes.has(code) ? code : "unknown error";
}

module.exports = { describeError };
