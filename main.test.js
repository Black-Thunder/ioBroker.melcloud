"use strict";

const assert = require("node:assert/strict");
const { roundValue } = require("./lib/commonDefines");

describe("MELCloud report rounding", () => {
	it("rounds consumption to three decimal places", () => {
		assert.equal(roundValue(1.2346, 3), 1.235);
		assert.equal(roundValue(1.2344, 3), 1.234);
		assert.equal(roundValue(0, 3), 0);
	});
});
