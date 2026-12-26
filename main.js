"use strict";

// The adapter-core module gives you access to the core ioBroker functions
const utils = require("@iobroker/adapter-core");

// Needed modules
const cloudPlatform = require("./lib/melcloudPlatform");
const commonDefines = require("./lib/commonDefines");

const { describeError } = require("./lib/safeLog");
const { getHealth } = require("./lib/health");

class ConfigurationError extends Error {}

class Melcloud extends utils.Adapter {
	/**
	 * @param {Partial<ioBroker.AdapterOptions>} [options]
	 */
	constructor(options) {
		// @ts-expect-error no issue
		super({
			...options,
			name: "melcloud",
		});
		this.on("ready", this.onReady.bind(this));
		this.on("stateChange", this.onStateChange.bind(this));
		this.on("message", this.onMessage.bind(this));
		this.on("unload", this.onUnload.bind(this));
		this.credentialsUnavailable = false;
		this.cloud = null;
		this.unloading = false;
		this.commandQueues = new Map();
		this.confirmedValues = new Map();
		this.deviceObjects = []; // array of all device objects
		this.currentKnownDeviceIDs = []; // array of all current known device IDs
	}

	/** @param {ioBroker.Message} obj */
	onMessage(obj) {
		if (obj?.command === "getHealth" && obj.callback) {
			this.sendTo(obj.from, obj.command, getHealth(this), obj.callback);
		}
	}

	async checkSettings() {
		this.log.debug("Checking adapter settings...");

		// Minimum pollingInterval = 5 to prevent rate limiting
		if (!Number.isFinite(this.config.pollingInterval) || this.config.pollingInterval < 5) {
			this.config.pollingInterval = 5;
			this.log.warn(
				"Polling interval can't be set lower than 5 minutes to avoid being throttled by the MELCloud servers. Now set to 5 minutes.",
			);
		}

		if (this.config.ignoreSslErrors) {
			this.log.info("SSL errors are ignored when communicating with the cloud. This is potentially insecure!");
		}
	}

	/**
	 * Resolves the MELCloud login credentials.
	 *
	 * Credentials from the central credential store are preferred.
	 * Legacy adapter configuration is used as fallback.
	 *
	 * @returns {Promise<{login: string, password: string, managed: boolean}>}
	 */
	async resolveCredentials() {
		if (this.config.melCloudCredentialId) {
			if (!utils.Credentials?.getCredentials) {
				throw new ConfigurationError(
					"The credentials manager is not available. Please update js-controller to 7.2.2 or higher.",
				);
			}

			const credential = await utils.Credentials.getCredentials(this, this.config.melCloudCredentialId);

			if (utils.Credentials.getCredentialForm(credential.values) !== "login") {
				throw new ConfigurationError(`The selected credential must contain login and password.`);
			}

			if (!credential.values.login || !credential.values.password) {
				throw new ConfigurationError(`The selected credential is incomplete.`);
			}

			return {
				login: credential.values.login.toString(),
				password: credential.values.password.toString(),
				managed: true,
			};
		}

		if (!this.config.melCloudEmail) {
			throw new ConfigurationError("MELCloud username empty! Check settings.");
		}

		if (!this.config.melCloudPassword) {
			throw new ConfigurationError("MELCloud password empty! Check settings.");
		}

		return {
			login: this.config.melCloudEmail,
			password: this.config.melCloudPassword,
			managed: false,
		};
	}

	async subscribeToCredentialChanges() {
		this.log.debug(`Subscribing to credential changes.`);

		const unsubscribe = await utils.Credentials.subscribeCredentials(
			this,
			this.config.melCloudCredentialId,
			(_id, credential) => {
				return this.onCredentialChange(credential?.values).catch(error => {
					this.log.error(`Failed to apply credential change (${describeError(error)}).`);
				});
			},
		);

		// Registration can finish after the instance has already been stopped.
		if (this.unloading) {
			await unsubscribe();
			return;
		}
		this.credentialUnsubscribe = unsubscribe;
		this.log.debug(`Subscribed to credential changes.`);
	}

	async onCredentialChange(values) {
		if (this.unloading) {
			return;
		}
		if (!values || utils.Credentials.getCredentialForm(values) !== "login" || !values.login || !values.password) {
			this.credentialsUnavailable = true;
			this.disconnectCloud();
			this.log.warn("The selected credential was removed or is incomplete. MELCloud connection stopped.");
			await this.setAdapterConnectionState(false);
			return;
		}
		this.log.info("The selected credential changed. Reconnecting to MELCloud...");
		await this.connectToCloud({ login: values.login.toString(), password: values.password.toString() });
	}

	disconnectCloud() {
		this.cloud?.stopPolling();
		this.cloud = null;
		this.deviceObjects.length = 0;
		this.confirmedValues.clear();
		this.commandQueues.clear();
	}

	async setAdapterConnectionState(isConnected) {
		await this.setStateChangedAsync(
			`${commonDefines.AdapterDatapointIDs.Info}.${commonDefines.AdapterStateIDs.Connection}`,
			isConnected,
			true,
		);
		await this.setForeignState(`system.adapter.${this.namespace}.connected`, isConnected, true);
	}

	async saveKnownDeviceIDs() {
		this.log.debug("Getting current known devices...");
		const prefix = `${this.namespace}.${commonDefines.AdapterDatapointIDs.Devices}.`;
		const objects = await this.getAdapterObjectsAsync();

		for (const id of Object.keys(objects)) {
			if (!id.startsWith(prefix)) {
				continue;
			}

			const segment = id.slice(prefix.length).split(".")[0];
			const deviceId = Number(segment);

			// Add each device only one time
			if (
				Number.isSafeInteger(deviceId) &&
				deviceId > 0 &&
				String(deviceId) === segment &&
				!this.currentKnownDeviceIDs.includes(deviceId)
			) {
				this.currentKnownDeviceIDs.push(deviceId);
				this.log.debug(`Found known device: ${deviceId}`);
			}
		}

		if (this.currentKnownDeviceIDs.length == 0) {
			this.log.debug("No known devices found.");
		}
	}

	async deleteMelDevice(id) {
		if (!Number.isSafeInteger(id) || id <= 0) {
			throw new Error("Invalid device ID for removal.");
		}
		const prefix = `${this.namespace}.${commonDefines.AdapterDatapointIDs.Devices}.${id}`;
		const objects = await this.getAdapterObjectsAsync();
		const matches = Object.keys(objects).filter(key => key === prefix || key.startsWith(`${prefix}.`));
		// Remove children first so a failed deletion leaves the device discoverable.
		for (const key of matches.sort((a, b) => b.length - a.length)) {
			const objID = key.slice(this.namespace.length + 1);
			this.log.debug(`Deleting object '${objID}'`);
			await this.delObjectAsync(objID);
		}
	}

	async initObjects() {
		this.log.debug("Initializing objects...");

		await this.setObjectNotExistsAsync(commonDefines.AdapterDatapointIDs.Devices, {
			type: "folder",
			common: {
				name: "Devices",
			},
			native: {},
		});

		//#region INFO
		await this.setObjectNotExistsAsync(commonDefines.AdapterDatapointIDs.Info, {
			type: "channel",
			common: {
				name: "Adapter information",
			},
			native: {},
		});

		await this.setObjectNotExistsAsync(
			`${commonDefines.AdapterDatapointIDs.Info}.${commonDefines.AdapterStateIDs.Connection}`,
			{
				type: "state",
				common: {
					name: "Connection to cloud",
					type: "boolean",
					role: "indicator.connected",
					read: true,
					write: false,
					def: false,
					desc: "Indicates if connection to MELCloud was successful or not",
				},
				native: {},
			},
		);
		await this.setAdapterConnectionState(false);
		//#endregion

		//#region REPORTS (cumulated for all supported devices)
		let reportsPrefix = `${commonDefines.AdapterDatapointIDs.Reports}`;

		await this.setObjectNotExistsAsync(reportsPrefix, {
			type: "channel",
			common: {
				name: "Cumulated report for all supported devices",
			},
			native: {},
		});

		reportsPrefix += ".";

		await this.setObjectNotExistsAsync(
			reportsPrefix + commonDefines.CommonDeviceStateIDs.PowerConsumptionReportStartDate,
			{
				type: "state",
				common: {
					name: "Report start date (format: YYYY-MM-DD)",
					type: "string",
					role: "date",
					read: true,
					write: true,
					desc: "Report data will be collected starting at this date",
				},
				native: {},
			},
		);

		await this.setObjectNotExistsAsync(
			reportsPrefix + commonDefines.CommonDeviceStateIDs.PowerConsumptionReportEndDate,
			{
				type: "state",
				common: {
					name: "Report end date (format: YYYY-MM-DD)",
					type: "string",
					role: "date",
					read: true,
					write: true,
					desc: "Report data will be collected until this date",
				},
				native: {},
			},
		);

		await this.setObjectNotExistsAsync(
			reportsPrefix + commonDefines.CommonDeviceStateIDs.GetCumulatedPowerConsumptionReport,
			{
				type: "state",
				common: {
					name: "Get current power consumption report for all supported devices",
					type: "boolean",
					role: "button",
					read: false,
					write: true,
					def: false,
					desc: "Get current power consumption report for all supported devices",
				},
				native: {},
			},
		);

		let lastReportDataPrefix = `${commonDefines.AdapterDatapointIDs.Reports}.${commonDefines.AdapterDatapointIDs.LastReportData}`;
		await this.setObjectNotExistsAsync(lastReportDataPrefix, {
			type: "channel",
			common: {
				name: "Last report data for all supported devices",
			},
			native: {},
		});

		lastReportDataPrefix += ".";
		const reportModes = [
			commonDefines.AtaDeviceOperationModes.HEAT.id,
			commonDefines.AtaDeviceOperationModes.COOL.id,
			commonDefines.AtaDeviceOperationModes.AUTO.id,
			commonDefines.AtaDeviceOperationModes.VENT.id,
			commonDefines.AtaDeviceOperationModes.DRY.id,
			"HotWater",
		];

		reportModes.forEach(mode => {
			this.setObjectNotExistsAsync(
				lastReportDataPrefix + commonDefines.CommonDeviceStateIDs.TotalPowerConsumptionPrefix + mode,
				{
					type: "state",
					common: {
						name: `Total power consumption for mode '${mode}'`,
						type: "number",
						role: "value.power.consumption",
						min: 0,
						read: true,
						write: false,
						unit: "kWh",
						def: 0,
						desc: `Total power consumption for mode '${mode}'`,
					},
					native: {},
				},
			);

			if (
				mode == commonDefines.AtaDeviceOperationModes.AUTO.id ||
				mode == commonDefines.AtaDeviceOperationModes.DRY.id ||
				mode == commonDefines.AtaDeviceOperationModes.VENT.id
			) {
				return;
			}

			this.setObjectNotExistsAsync(
				lastReportDataPrefix + commonDefines.CommonDeviceStateIDs.TotalPowerProductionPrefix + mode,
				{
					type: "state",
					common: {
						name: `Total power production for mode '${mode}'`,
						type: "number",
						role: "value.power.consumption",
						min: 0,
						read: true,
						write: false,
						unit: "kWh",
						def: 0,
						desc: `Total power production for mode '${mode}'`,
					},
					native: {},
				},
			);
		});

		await this.setObjectNotExistsAsync(
			lastReportDataPrefix + commonDefines.CommonDeviceStateIDs.TotalPowerConsumptionPrefix,
			{
				type: "state",
				common: {
					name: "Total power consumption for all modes",
					type: "number",
					role: "value.power.consumption",
					min: 0,
					read: true,
					write: false,
					unit: "kWh",
					def: 0,
					desc: "Total power consumption for all modes",
				},
				native: {},
			},
		);

		await this.setObjectNotExistsAsync(
			lastReportDataPrefix + commonDefines.CommonDeviceStateIDs.TotalPowerProductionPrefix,
			{
				type: "state",
				common: {
					name: "Total power production for all modes",
					type: "number",
					role: "value.power.consumption",
					min: 0,
					read: true,
					write: false,
					unit: "kWh",
					def: 0,
					desc: "Total power production for all modes",
				},
				native: {},
			},
		);

		await this.setObjectNotExistsAsync(
			lastReportDataPrefix + commonDefines.CommonDeviceStateIDs.TotalReportedMinutes,
			{
				type: "state",
				common: {
					name: "Total power consumption minutes",
					type: "number",
					role: "value",
					min: 0,
					read: true,
					write: false,
					unit: "min",
					def: 0,
					desc: "Total operation time",
				},
				native: {},
			},
		);
		//#endregion
	}

	/**
	 * Is called when databases are connected and adapter received configuration.
	 */
	async onReady() {
		try {
			await this.initObjects();
			await this.checkSettings();

			const credentials = await this.resolveCredentials().catch(error => {
				this.credentialsUnavailable = true;
				throw error;
			});

			await this.saveKnownDeviceIDs();

			await this.connectToCloud(credentials);
			if (this.unloading) {
				return;
			}

			this.subscribeStates("devices.*.control.*");
			this.subscribeStates("devices.*.reports.getPowerConsumptionReport");
			this.subscribeStates("reports.getCumulatedPowerConsumptionReport");

			if (credentials.managed) {
				await this.subscribeToCredentialChanges();
			}
		} catch (error) {
			this.log.error(
				error instanceof ConfigurationError
					? error.message
					: `Adapter initialization failed. Check the configured credentials and connection (${describeError(error)}).`,
			);
		}
	}

	/**
	 * @param {{login: string, password: string}} credentials
	 */
	async connectToCloud(credentials) {
		this.log.info(
			`Connecting initially to MELCloud and retrieving device data. Polling is ${
				this.config.enablePolling ? `enabled (interval: ${this.config.pollingInterval} minutes)` : "disabled"
			}.`,
		);

		if (this.unloading) {
			return;
		}
		this.disconnectCloud();
		this.credentialsUnavailable = false;
		const cloud = new cloudPlatform.MelCloudPlatform(this, credentials);
		this.cloud = cloud;
		await this.setAdapterConnectionState(false);
		await cloud.runCycle();
	}

	/**
	 * Is called when adapter shuts down - callback has to be called under any circumstances!
	 * @param {() => void} callback
	 */
	async onUnload(callback) {
		try {
			this.unloading = true;
			const unsubscribe = this.credentialUnsubscribe;
			this.credentialUnsubscribe = null;
			try {
				this.disconnectCloud();
				await this.setAdapterConnectionState(false);
			} finally {
				await unsubscribe?.();
			}

			this.log.debug("onUnload(): Cleaned everything up...");
		} catch (error) {
			this.log.error(`Error during cleanup: ${describeError(error)}`);
		} finally {
			callback();
		}
	}

	/**
	 * Is called if a subscribed state changes
	 * @param {string} id
	 * @param {ioBroker.State | null | undefined} state
	 */
	async onStateChange(id, state) {
		if (this.unloading || !id.startsWith(`${this.namespace}.`)) {
			return;
		}
		if (!state) {
			this.confirmedValues.delete(id);
			return;
		}
		if (state.ack) {
			this.confirmedValues.set(id, state.val);
			return;
		}
		if (state.ack !== false) {
			return;
		}
		const relative = id.slice(this.namespace.length + 1);
		const [, deviceId] = relative.split(".");
		const queue = this.commandQueues.get(deviceId) ?? Promise.resolve();
		// A second command must see the result of the previous one, even after a failure.
		const cloud = this.cloud;
		const task = queue
			.then(() => {
				if (!this.unloading && cloud === this.cloud) {
					return this.executeCommand(id, relative, state);
				}
			})
			.catch(error => {
				this.log.error(`Failed to process command for ${relative} (${describeError(error)}).`);
			});
		this.commandQueues.set(deviceId, task);
		await task;
		if (this.commandQueues.get(deviceId) === task) {
			this.commandQueues.delete(deviceId);
		}
	}

	async executeCommand(id, relative, state) {
		const [, deviceId, , option] = relative.split(".");
		const device = this.deviceObjects.find(obj => String(obj.id) === deviceId);
		const aggregate = relative === "reports.getCumulatedPowerConsumptionReport";
		if (aggregate || option === commonDefines.CommonDeviceStateIDs.GetPowerConsumptionReport) {
			const cloud = this.cloud;
			try {
				if (aggregate) {
					await this.GetCumulatedReport();
				} else {
					await device.getPowerConsumptionReport();
				}
			} finally {
				if (!this.unloading && cloud === this.cloud) {
					await this.setState(relative, false, true);
				}
			}
			return;
		}

		const timer = option === commonDefines.CommonDeviceStateIDs.TimerToogle;
		const property = option === "mode" ? "operationMode" : option;
		const known = timer ? this.confirmedValues.get(id) : (device?.[property] ?? this.confirmedValues.get(id));
		const handlers = {
			[commonDefines.DeviceTypes.AirToAir]: this.processAtaDeviceCommand,
			[commonDefines.DeviceTypes.AirToWater]: this.processAtwDeviceCommand,
			[commonDefines.DeviceTypes.EnergyRecoveryVentilation]: this.processErvDeviceCommand,
		};
		const handler = device && handlers[device.deviceType];
		try {
			if (!handler) {
				throw new Error("Device unavailable");
			}
			if (!timer && known != null && known === state.val) {
				await this.setState(relative, known, true);
				return;
			}
			await handler.call(this, option, state, device);
		} catch (error) {
			this.log.error(
				`MELCloud command failed for ${relative} (${describeError(error)}). Check the device and connection.`,
			);
			if (this.unloading || device?.platform?.stopped) {
				return;
			}
			const actual = timer ? (device?.confirmedTimer ?? known) : (device?.[property] ?? known);
			if (typeof actual === "boolean" || Number.isFinite(actual)) {
				await this.setState(relative, actual, true);
			}
		}
	}

	async GetCumulatedReport() {
		const cloud = this.cloud;
		const devices = this.deviceObjects.filter(device => typeof device.getPowerConsumptionReport === "function");
		if (!devices.length) {
			this.log.warn("No devices available for the power consumption report.");
			return;
		}
		await Promise.all(devices.map(device => device.getPowerConsumptionReport(true)));
		if (!this.unloading && cloud === this.cloud) {
			await this.UpdateCumulatedReportData(devices);
		}
	}

	async UpdateCumulatedReportData(deviceObjs) {
		const cumulatedLastReportDataPrefix = `${commonDefines.AdapterDatapointIDs.Reports}.${commonDefines.AdapterDatapointIDs.LastReportData}.`;
		let totalConsumption = 0,
			totalConsumptionCool = 0,
			totalConsumptionHeat = 0,
			totalConsumptionDry = 0,
			totalConsumptionVent = 0,
			totalConsumptionAuto = 0,
			totalConsumptionMinutes = 0;
		const aggregatedDeviceGroups = [];

		for (const obj of deviceObjs) {
			// Check if device is already part of aggregation group to exclude duplicated values
			if (
				obj.linkedDevicesIncludedInArregateEnergyReport &&
				obj.linkedDevicesIncludedInArregateEnergyReport != ""
			) {
				if (aggregatedDeviceGroups.length == 0) {
					aggregatedDeviceGroups.push({
						groupName: obj.linkedDevicesIncludedInArregateEnergyReport,
						alreadyProcessed: false,
					});
				}

				let isKnownGroup = false;

				for (let i = 0; i < aggregatedDeviceGroups.length; i++) {
					const aggregatedGroup = aggregatedDeviceGroups[i];

					if (aggregatedGroup.groupName.includes(obj.name) && !aggregatedGroup.alreadyProcessed) {
						this.log.debug(
							`Device ${obj.id} is part of an aggregated group. Excluding the other devices from this group for cumulated reports.`,
						);
						totalConsumptionCool += obj.totalPowerConsumptionCooling;
						totalConsumptionHeat += obj.totalPowerConsumptionHeating;
						totalConsumptionAuto += obj.totalPowerConsumptionAuto;
						totalConsumptionDry += obj.totalPowerConsumptionDry;
						totalConsumptionVent += obj.totalPowerConsumptionVent;
						totalConsumptionMinutes = obj.totalPowerConsumptionMinutes; // same for all devices

						totalConsumption +=
							totalConsumptionCool +
							totalConsumptionHeat +
							totalConsumptionAuto +
							totalConsumptionDry +
							totalConsumptionVent;

						aggregatedGroup.alreadyProcessed = true;
						isKnownGroup = true;
						break;
					}
				}

				if (!isKnownGroup) {
					aggregatedDeviceGroups.push({
						groupName: obj.linkedDevicesIncludedInArregateEnergyReport,
						alreadyProcessed: false,
					});
				}
			} else {
				// Device is not part of any aggregation group, just take the values as they are
				totalConsumptionCool += obj.totalPowerConsumptionCooling;
				totalConsumptionHeat += obj.totalPowerConsumptionHeating;
				totalConsumptionAuto += obj.totalPowerConsumptionAuto;
				totalConsumptionDry += obj.totalPowerConsumptionDry;
				totalConsumptionVent += obj.totalPowerConsumptionVent;
				totalConsumptionMinutes += obj.totalPowerConsumptionMinutes;

				totalConsumption +=
					totalConsumptionCool +
					totalConsumptionHeat +
					totalConsumptionAuto +
					totalConsumptionDry +
					totalConsumptionVent;
			}
		}

		await this.setStateChangedAsync(
			cumulatedLastReportDataPrefix +
				commonDefines.CommonDeviceStateIDs.TotalPowerConsumptionPrefix +
				commonDefines.AtaDeviceOperationModes.COOL.id,
			commonDefines.roundValue(totalConsumptionCool, 3),
			true,
		);
		await this.setStateChangedAsync(
			cumulatedLastReportDataPrefix +
				commonDefines.CommonDeviceStateIDs.TotalPowerConsumptionPrefix +
				commonDefines.AtaDeviceOperationModes.HEAT.id,
			commonDefines.roundValue(totalConsumptionHeat, 3),
			true,
		);
		await this.setStateChangedAsync(
			cumulatedLastReportDataPrefix +
				commonDefines.CommonDeviceStateIDs.TotalPowerConsumptionPrefix +
				commonDefines.AtaDeviceOperationModes.AUTO.id,
			commonDefines.roundValue(totalConsumptionAuto, 3),
			true,
		);
		await this.setStateChangedAsync(
			cumulatedLastReportDataPrefix +
				commonDefines.CommonDeviceStateIDs.TotalPowerConsumptionPrefix +
				commonDefines.AtaDeviceOperationModes.DRY.id,
			commonDefines.roundValue(totalConsumptionDry, 3),
			true,
		);
		await this.setStateChangedAsync(
			cumulatedLastReportDataPrefix +
				commonDefines.CommonDeviceStateIDs.TotalPowerConsumptionPrefix +
				commonDefines.AtaDeviceOperationModes.VENT.id,
			commonDefines.roundValue(totalConsumptionVent, 3),
			true,
		);
		await this.setStateChangedAsync(
			cumulatedLastReportDataPrefix + commonDefines.CommonDeviceStateIDs.TotalPowerConsumptionPrefix,
			commonDefines.roundValue(totalConsumption, 3),
			true,
		);
		await this.setStateChangedAsync(
			cumulatedLastReportDataPrefix + commonDefines.CommonDeviceStateIDs.TotalReportedMinutes,
			totalConsumptionMinutes,
			true,
		);

		this.log.debug(`Updated cumulated report data for all devices`);
	}

	mapAtaDeviceOperationMode(value) {
		return this.mapDeviceOperationMode(value, commonDefines.AtaDeviceOperationModes, "ATA");
	}

	mapAtwDeviceOperationMode(value) {
		return this.mapDeviceOperationMode(value, commonDefines.AtwDeviceOperationModes, "ATW");
	}

	mapAtwDeviceZoneOperationMode(value) {
		return this.mapDeviceOperationMode(value, commonDefines.AtwDeviceZoneOperationModes, "ATW zone");
	}

	mapERVDeviceOperationMode(value) {
		return this.mapDeviceOperationMode(value, commonDefines.ErvDeviceOperationModes, "ERV");
	}

	mapDeviceOperationMode(value, enumObject, deviceName) {
		const numValue = Number(value);

		if (isNaN(numValue)) {
			this.log.error(`Invalid ${deviceName} operation mode type (not a number)`);
			return enumObject.UNDEF;
		}

		const foundMode = Object.values(enumObject).find(mode => mode.value === numValue);

		if (!foundMode) {
			this.log.error(`Unsupported ${deviceName} operation mode`);
			return enumObject.UNDEF;
		}

		return foundMode;
	}

	processAtaDeviceCommand(controlOption, state, device) {
		switch (controlOption) {
			case commonDefines.AtaDeviceStateIDs.Power:
				if (state.val) {
					// switch on using current operation mode
					return device.setDevice(
						commonDefines.AtaDeviceOptions.PowerState,
						commonDefines.DevicePowerStates.ON,
					);
				}
				// switch off
				return device.setDevice(commonDefines.AtaDeviceOptions.PowerState, commonDefines.DevicePowerStates.OFF);

			case commonDefines.AtaDeviceStateIDs.Mode:
				return device.setDevice(
					commonDefines.AtaDeviceOptions.TargetHeatingCoolingState,
					this.mapAtaDeviceOperationMode(state.val),
				);
			case commonDefines.AtaDeviceStateIDs.TargetTemp:
				return device.setDevice(commonDefines.AtaDeviceOptions.TargetTemperature, state.val);
			case commonDefines.AtaDeviceStateIDs.FanSpeedManual:
				return device.setDevice(commonDefines.AtaDeviceOptions.FanSpeed, state.val);
			case commonDefines.AtaDeviceStateIDs.VaneVerticalDirection:
				return device.setDevice(commonDefines.AtaDeviceOptions.VaneVerticalDirection, state.val);
			case commonDefines.AtaDeviceStateIDs.VaneHorizontalDirection:
				return device.setDevice(commonDefines.AtaDeviceOptions.VaneHorizontalDirection, state.val);
			case commonDefines.CommonDeviceStateIDs.TimerToogle:
				return device.toggleTimerState(state.val);

			default:
				this.log.error(
					`Unsupported ATA control option: ${controlOption} - Please report this to the developer!`,
				);
				throw new Error("Unsupported control option");
		}
	}

	processAtwDeviceCommand(controlOption, state, device) {
		switch (controlOption) {
			case commonDefines.AtwDeviceStateIDs.Power:
				if (state.val) {
					// switch on using current operation mode
					return device.setDevice(
						commonDefines.AtwDeviceOptions.PowerState,
						commonDefines.DevicePowerStates.ON,
					);
				}
				// switch off
				return device.setDevice(commonDefines.AtwDeviceOptions.PowerState, commonDefines.DevicePowerStates.OFF);

			case commonDefines.AtwDeviceStateIDs.ForcedHotWaterMode:
				return device.setDevice(commonDefines.AtwDeviceOptions.ForcedHotWaterMode, state.val);
			case commonDefines.AtwDeviceStateIDs.OperationModeZone1:
				return device.setDevice(
					commonDefines.AtwDeviceOptions.OperationModeZone1,
					this.mapAtwDeviceZoneOperationMode(state.val),
				);
			case commonDefines.AtwDeviceStateIDs.OperationModeZone2:
				return device.setDevice(
					commonDefines.AtwDeviceOptions.OperationModeZone2,
					this.mapAtwDeviceZoneOperationMode(state.val),
				);
			case commonDefines.AtwDeviceStateIDs.SetTankWaterTemperature:
				return device.setDevice(commonDefines.AtwDeviceOptions.SetTankWaterTemperature, state.val);
			case commonDefines.AtwDeviceStateIDs.SetTemperatureZone1:
				return device.setDevice(commonDefines.AtwDeviceOptions.SetTemperatureZone1, state.val);
			case commonDefines.AtwDeviceStateIDs.SetTemperatureZone2:
				return device.setDevice(commonDefines.AtwDeviceOptions.SetTemperatureZone2, state.val);
			case commonDefines.AtwDeviceStateIDs.SetHeatFlowTemperatureZone1:
				return device.setDevice(commonDefines.AtwDeviceOptions.SetHeatFlowTemperatureZone1, state.val);
			case commonDefines.AtwDeviceStateIDs.SetHeatFlowTemperatureZone2:
				return device.setDevice(commonDefines.AtwDeviceOptions.SetHeatFlowTemperatureZone2, state.val);
			case commonDefines.AtwDeviceStateIDs.SetCoolFlowTemperatureZone1:
				return device.setDevice(commonDefines.AtwDeviceOptions.SetCoolFlowTemperatureZone1, state.val);
			case commonDefines.AtwDeviceStateIDs.SetCoolFlowTemperatureZone2:
				return device.setDevice(commonDefines.AtwDeviceOptions.SetCoolFlowTemperatureZone2, state.val);
			case commonDefines.CommonDeviceStateIDs.TimerToogle:
				return device.toggleTimerState(state.val);

			default:
				this.log.error(
					`Unsupported ATW control option: ${controlOption} - Please report this to the developer!`,
				);
				throw new Error("Unsupported control option");
		}
	}

	processErvDeviceCommand(controlOption, state, device) {
		switch (controlOption) {
			case commonDefines.ErvDeviceStateIDs.Power:
				if (state.val) {
					// switch on using current operation mode
					return device.setDevice(
						commonDefines.ErvDeviceOptions.PowerState,
						commonDefines.DevicePowerStates.ON,
					);
				}
				// switch off
				return device.setDevice(commonDefines.ErvDeviceOptions.PowerState, commonDefines.DevicePowerStates.OFF);

			case commonDefines.ErvDeviceStateIDs.Mode:
				return device.setDevice(
					commonDefines.ErvDeviceOptions.OperationMode,
					this.mapERVDeviceOperationMode(state.val),
				);
			case commonDefines.ErvDeviceStateIDs.FanSpeed:
				return device.setDevice(commonDefines.ErvDeviceOptions.FanSpeed, state.val);
			default:
				this.log.error(
					`Unsupported ERV control option: ${controlOption} - Please report this to the developer!`,
				);
				throw new Error("Unsupported control option");
		}
	}
}

if (require.main !== module) {
	// Export the constructor in compact mode
	/**
	 * @param {Partial<ioBroker.AdapterOptions>} [options]
	 */
	module.exports = options => new Melcloud(options);
} else {
	// otherwise start the instance directly
	new Melcloud();
}
