"use strict";

const Axios = require("axios").default;
const commonDefines = require("./commonDefines");
const HttpStatus = require("http-status-codes");

class MelcloudBaseDevice {
	constructor(adapter, platform, deviceType) {
		this.adapter = adapter;
		this.platform = platform;
		this.deviceType = deviceType;

		this.airInfo = null;
		this.confirmedTimer = undefined;
		this.hasBeenCreated = false;

		// Info
		this.id = -1;
		this.name = "";
		this.serialNumber = "";
		this.macAddress = "";
		this.buildingId = -1;
		this.floorId = -1;
		this.canCool = false;
		this.canHeat = false;
		this.lastCommunication = null;
		this.nextCommunication = null;
		this.deviceOnline = false;
		this.deviceHasError = false;
		this.errorMessages = "";
		this.errorCode = 8000;

		// Control
		this.power = false;
		this.timerToggle = false;

		// Reports
		this.powerConsumptionReportStartDate = "";
		this.powerConsumptionReportEndDate = "";
		this.totalPowerConsumptionCooling = 0;
		this.totalPowerConsumptionHeating = 0;
		this.totalPowerConsumptionMinutes = 0;
		this.rawPowerConsumptionReportData = null;
		this.linkedDevicesIncludedInArregateEnergyReport = "";
	}

	async createStates(prefix, stateDefs) {
		for (const def of stateDefs) {
			const stateName = def.id != null ? `${prefix}.${def.id}` : prefix;
			await this.adapter.extendObjectAsync(stateName, def.definition);
		}
	}

	async createCommonStates() {
		let deviceTypeName = "";
		switch (this.deviceType) {
			case commonDefines.DeviceTypes.AirToAir:
				deviceTypeName = "AirToAir";
				break;
			case commonDefines.DeviceTypes.AirToWater:
				deviceTypeName = "AirToWater";
				break;
			case commonDefines.DeviceTypes.EnergyRecoveryVentilation:
				deviceTypeName = "EnergyRecoveryVentilation";
				break;
			default:
				break;
		}

		const devicePrefix = `${commonDefines.AdapterDatapointIDs.Devices}.${this.id}`;
		await this.createStates(devicePrefix, [
			{
				id: null,
				definition: {
					type: "device",
					common: {
						statusStates: {
							onlineId: `${this.adapter.namespace}.${devicePrefix}.${commonDefines.AdapterDatapointIDs.Info}.${commonDefines.CommonDeviceStateIDs.DeviceOnline}`,
							errorId: `${this.adapter.namespace}.${devicePrefix}.${commonDefines.AdapterDatapointIDs.Info}.${commonDefines.CommonDeviceStateIDs.DeviceHasError}`,
						},
						name: `${deviceTypeName} Device ${this.id} (${this.name})`,
					},
					native: {},
				},
			},
		]);

		//#region INFO
		const infoPrefix = `${devicePrefix}.${commonDefines.AdapterDatapointIDs.Info}`;

		await this.createStates(infoPrefix, [
			{
				id: null,
				definition: {
					type: "channel",
					common: {
						name: "Device information",
					},
					native: {},
				},
			},
			{
				id: commonDefines.CommonDeviceStateIDs.DeviceName,
				definition: {
					type: "state",
					common: {
						name: "Device name",
						type: "string",
						role: "info.name",
						read: true,
						write: false,
						def: this.name,
						desc: "MELCloud device name",
					},
					native: {},
				},
			},
			{
				id: commonDefines.CommonDeviceStateIDs.DeviceType,
				definition: {
					type: "state",
					common: {
						name: "Device type",
						type: "number",
						role: "value",
						states: {
							0: "Air to air heat pump / air conditioner (ATA)",
							1: "Air to water heat pump (ATW)",
							3: "Energy recovery ventilation (ERV)",
						},
						read: true,
						write: false,
						def: this.deviceType,
						desc: "MELCloud device type",
					},
					native: {},
				},
			},
			{
				id: commonDefines.CommonDeviceStateIDs.SerialNumber,
				definition: {
					type: "state",
					common: {
						name: "Serial number",
						type: "string",
						role: "value",
						read: true,
						write: false,
						def: this.serialNumber,
						desc: "Serial number of the device",
					},
					native: {},
				},
			},
			{
				id: commonDefines.CommonDeviceStateIDs.MacAddress,
				definition: {
					type: "state",
					common: {
						name: "MAC address",
						type: "string",
						role: "info.mac",
						read: true,
						write: false,
						def: this.macAddress,
						desc: "MAC address of the device",
					},
					native: {},
				},
			},
			{
				id: commonDefines.CommonDeviceStateIDs.BuildingId,
				definition: {
					type: "state",
					common: {
						name: "Building ID",
						type: "number",
						role: "value",
						read: true,
						write: false,
						def: this.buildingId,
						desc: "MELCloud building ID",
					},
					native: {},
				},
			},
			{
				id: commonDefines.CommonDeviceStateIDs.FloorId,
				definition: {
					type: "state",
					common: {
						name: "Floor ID",
						type: "number",
						role: "value",
						read: true,
						write: false,
						def: this.floorId,
						desc: "MELCloud floor ID",
					},
					native: {},
				},
			},
			{
				id: commonDefines.CommonDeviceStateIDs.CanCool,
				definition: {
					type: "state",
					common: {
						name: "Ability to cool",
						type: "boolean",
						role: "value",
						read: true,
						write: false,
						def: this.canCool,
						desc: "Ability to cool",
					},
					native: {},
				},
			},
			{
				id: commonDefines.CommonDeviceStateIDs.CanHeat,
				definition: {
					type: "state",
					common: {
						name: "Ability to heat",
						type: "boolean",
						role: "value",
						read: true,
						write: false,
						def: this.canHeat,
						desc: "Ability to heat",
					},
					native: {},
				},
			},
			{
				id: commonDefines.CommonDeviceStateIDs.LastCommunication,
				definition: {
					type: "state",
					common: {
						name: "Last communication",
						type: "string",
						role: "date",
						read: true,
						write: false,
						def: this.lastCommunication,
						desc: "Last communication date/time (MELCloud to device)",
					},
					native: {},
				},
			},
			{
				id: commonDefines.CommonDeviceStateIDs.NextCommunication,
				definition: {
					type: "state",
					common: {
						name: "Next communication",
						type: "string",
						role: "date",
						read: true,
						write: false,
						def: this.nextCommunication,
						desc: "Next communication date/time (MELCloud to device)",
					},
					native: {},
				},
			},
			{
				id: commonDefines.CommonDeviceStateIDs.DeviceOnline,
				definition: {
					type: "state",
					common: {
						name: "Is device online",
						type: "boolean",
						role: "indicator.reachable",
						read: true,
						write: false,
						def: this.deviceOnline,
						desc: "Indicates if device is reachable",
					},
					native: {},
				},
			},
			{
				id: commonDefines.CommonDeviceStateIDs.DeviceUnreachable,
				definition: {
					type: "state",
					common: {
						name: "Is device unreachable",
						type: "boolean",
						role: "indicator.maintenance.unreach",
						read: true,
						write: false,
						def: !this.deviceOnline,
						desc: "Indicates if MELCloud reports the device as offline",
					},
					native: {},
				},
			},
			{
				id: commonDefines.CommonDeviceStateIDs.DeviceHasError,
				definition: {
					type: "state",
					common: {
						name: "Has device an error",
						type: "boolean",
						role: "indicator.maintenance.alarm",
						read: true,
						write: false,
						def: this.deviceHasError,
						desc: "Indicates if device has an error",
					},
					native: {},
				},
			},
			{
				id: commonDefines.CommonDeviceStateIDs.ErrorMessages,
				definition: {
					type: "state",
					common: {
						name: "Error messages",
						type: "string",
						role: "value",
						read: true,
						write: false,
						def: this.errorMessages,
						desc: "Current error messages",
					},
					native: {},
				},
			},
			{
				id: commonDefines.CommonDeviceStateIDs.ErrorCode,
				definition: {
					type: "state",
					common: {
						name: "Error code",
						type: "number",
						role: "value",
						read: true,
						write: false,
						def: this.errorCode,
						desc: "Current error code",
						states: {
							8000: "No error",
						},
					},
					native: {},
				},
			},
		]);
		//#endregion

		//#region CONTROL
		const controlPrefix = `${devicePrefix}.${commonDefines.AdapterDatapointIDs.Control}`;

		await this.createStates(controlPrefix, [
			{
				id: null,
				definition: {
					type: "channel",
					common: {
						name: "Device control",
					},
					native: {},
				},
			},
			{
				id: commonDefines.CommonDeviceStateIDs.TimerToogle,
				definition: {
					type: "state",
					common: {
						name: "Timer toggle",
						type: "boolean",
						role: "switch.enable",
						read: true,
						write: true,
						def: this.timerToggle,
						desc: "Enable or disable the device's timer",
					},
					native: {},
				},
			},
		]);
		//#endregion

		//#region REPORTS
		if (this.deviceType != commonDefines.DeviceTypes.EnergyRecoveryVentilation) {
			const reportsPrefix = `${devicePrefix}.${commonDefines.AdapterDatapointIDs.Reports}`;

			await this.createStates(reportsPrefix, [
				{
					id: null,
					definition: {
						type: "channel",
						common: {
							name: "Device reports",
						},
						native: {},
					},
				},
				{
					id: commonDefines.CommonDeviceStateIDs.PowerConsumptionReportStartDate,
					definition: {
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
				},
				{
					id: commonDefines.CommonDeviceStateIDs.PowerConsumptionReportEndDate,
					definition: {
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
				},
				{
					id: commonDefines.CommonDeviceStateIDs.GetPowerConsumptionReport,
					definition: {
						type: "state",
						common: {
							name: "Get current power consumption report",
							type: "boolean",
							role: "button",
							read: false,
							write: true,
							def: false,
							desc: "Get current power consumption report",
						},
						native: {},
					},
				},
			]);

			const lastReportDataPrefix = `${devicePrefix}.${commonDefines.AdapterDatapointIDs.Reports}.${commonDefines.AdapterDatapointIDs.LastReportData}`;

			await this.createStates(lastReportDataPrefix, [
				{
					id: null,
					definition: {
						type: "channel",
						common: {
							name: "Last report data",
						},
						native: {},
					},
				},
				{
					id: commonDefines.CommonDeviceStateIDs.TotalPowerConsumptionPrefix,
					definition: {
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
				},
				{
					id: commonDefines.CommonDeviceStateIDs.TotalReportedMinutes,
					definition: {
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
				},
				{
					id: commonDefines.CommonDeviceStateIDs.RawPowerConsumptionData,
					definition: {
						type: "state",
						common: {
							name: "Raw data of current report",
							type: "string",
							role: "json",
							read: true,
							write: false,
							desc: "Raw data of current report",
						},
						native: {},
					},
				},
			]);
		}
		//#endregion
	}

	async UpdateCommonDeviceData() {
		//#region INFO
		const infoPrefix = `${commonDefines.AdapterDatapointIDs.Devices}.${this.id}.${commonDefines.AdapterDatapointIDs.Info}.`;

		await this.adapter.setStateChangedAsync(
			infoPrefix + commonDefines.CommonDeviceStateIDs.DeviceName,
			this.name,
			true,
		);
		await this.adapter.setStateChangedAsync(
			infoPrefix + commonDefines.CommonDeviceStateIDs.SerialNumber,
			this.serialNumber,
			true,
		);
		await this.adapter.setStateChangedAsync(
			infoPrefix + commonDefines.CommonDeviceStateIDs.MacAddress,
			this.macAddress,
			true,
		);
		await this.adapter.setStateChangedAsync(
			infoPrefix + commonDefines.CommonDeviceStateIDs.BuildingId,
			this.buildingId,
			true,
		);
		await this.adapter.setStateChangedAsync(
			infoPrefix + commonDefines.CommonDeviceStateIDs.FloorId,
			this.floorId,
			true,
		);
		await this.adapter.setStateChangedAsync(
			infoPrefix + commonDefines.CommonDeviceStateIDs.CanCool,
			this.canCool,
			true,
		);
		await this.adapter.setStateChangedAsync(
			infoPrefix + commonDefines.CommonDeviceStateIDs.CanHeat,
			this.canHeat,
			true,
		);
		await this.adapter.setStateChangedAsync(
			infoPrefix + commonDefines.CommonDeviceStateIDs.LastCommunication,
			this.lastCommunication,
			true,
		);
		await this.adapter.setStateChangedAsync(
			infoPrefix + commonDefines.CommonDeviceStateIDs.NextCommunication,
			this.nextCommunication,
			true,
		);
		const deviceOnline = this.deviceOnline;
		await this.adapter.setStateChangedAsync(
			infoPrefix + commonDefines.CommonDeviceStateIDs.DeviceOnline,
			deviceOnline,
			true,
		);
		await this.adapter.setStateChangedAsync(
			infoPrefix + commonDefines.CommonDeviceStateIDs.DeviceUnreachable,
			!deviceOnline,
			true,
		);
		await this.adapter.setStateChangedAsync(
			infoPrefix + commonDefines.CommonDeviceStateIDs.DeviceHasError,
			this.deviceHasError,
			true,
		);
		await this.adapter.setStateChangedAsync(
			infoPrefix + commonDefines.CommonDeviceStateIDs.ErrorMessages,
			this.errorMessages,
			true,
		);
		await this.adapter.setStateChangedAsync(
			infoPrefix + commonDefines.CommonDeviceStateIDs.ErrorCode,
			this.errorCode,
			true,
		);
		//#endregion
	}

	async UpdateCommonReportData() {
		const reportsPrefix = `${commonDefines.AdapterDatapointIDs.Devices}.${this.id}.${commonDefines.AdapterDatapointIDs.Reports}.`;

		await this.adapter.setStateChangedAsync(
			reportsPrefix + commonDefines.CommonDeviceStateIDs.PowerConsumptionReportStartDate,
			this.powerConsumptionReportStartDate,
			true,
		);
		await this.adapter.setStateChangedAsync(
			reportsPrefix + commonDefines.CommonDeviceStateIDs.PowerConsumptionReportEndDate,
			this.powerConsumptionReportEndDate,
			true,
		);

		const lastReportDataPrefix = `${commonDefines.AdapterDatapointIDs.Devices}.${this.id}.${commonDefines.AdapterDatapointIDs.Reports}.${commonDefines.AdapterDatapointIDs.LastReportData}.`;

		await this.adapter.setStateChangedAsync(
			lastReportDataPrefix + commonDefines.CommonDeviceStateIDs.TotalReportedMinutes,
			this.totalPowerConsumptionMinutes,
			true,
		);
		await this.adapter.setStateChangedAsync(
			lastReportDataPrefix + commonDefines.CommonDeviceStateIDs.RawPowerConsumptionData,
			JSON.stringify(this.rawPowerConsumptionReportData),
			true,
		);
	}

	async getDeviceInfo() {
		if (this.airInfo) {
			return this.airInfo;
		}
		const url = `https://app.melcloud.com/Mitsubishi.Wifi.Client/Device/Get?id=${this.id}&buildingID=${this.buildingId}`;
		const response = await Axios.get(url, {
			httpsAgent: this.platform.customHttpsAgent,
			headers: { Host: "app.melcloud.com", "X-MitsContextKey": this.platform.contextKey },
		});
		const data = response?.data;
		if (
			response?.status !== HttpStatus.StatusCodes.OK ||
			!data ||
			typeof data !== "object" ||
			Array.isArray(data) ||
			data.Success === false
		) {
			throw new Error("Missing device data");
		}
		this.airInfo = data;
		this.adapter.setTimeout(() => {
			if (this.airInfo === data) {
				this.airInfo = null;
			}
		}, 60000);
		return data;
	}

	// Keep the cached GET separate from the outgoing request. Only merge confirmed fields.
	async sendDeviceCommand(endpoint, request, field) {
		const previous = this.airInfo?.[field];
		try {
			const response = await Axios.post(
				`https://app.melcloud.com/Mitsubishi.Wifi.Client/Device/${endpoint}`,
				JSON.stringify(request),
				{
					httpsAgent: this.platform.customHttpsAgent,
					headers: {
						Host: "app.melcloud.com",
						"X-MitsContextKey": this.platform.contextKey,
						"Content-Type": "application/json; charset=utf-8",
					},
				},
			);
			const data = response?.data;
			const actual = data?.[field];
			if (
				response?.status !== HttpStatus.StatusCodes.OK ||
				data?.Success === false ||
				(typeof request[field] === "boolean" ? typeof actual !== "boolean" : !Number.isFinite(actual))
			) {
				throw new Error("Missing command confirmation");
			}
			if (this.airInfo) {
				this.airInfo[field] = actual;
			}
			this.lastCommunication = data.LastCommunication ?? this.lastCommunication;
			this.nextCommunication = data.NextCommunication ?? this.nextCommunication;
			if (typeof data.Offline === "boolean") {
				this.deviceOnline = !data.Offline;
			}
			this.errorCode = data.ErrorCode ?? this.errorCode;
			this.errorMessages = data.ErrorMessage ?? this.errorMessages;
			return data;
		} catch (error) {
			this.airInfo = null;
			// The GET immediately before this command may be newer than the last poll.
			if (typeof previous === "boolean" || Number.isFinite(previous)) {
				const properties = {
					SetTemperature: "targetTemp",
					SetFanSpeed: "fanSpeed",
					VaneHorizontal: "vaneHorizontalDirection",
					VaneVertical: "vaneVerticalDirection",
				};
				const property = properties[field] ?? field[0].toLowerCase() + field.slice(1);
				this[property] = previous;
			}
			throw error;
		}
	}

	async buildPowerConsumptionReportRequestBody(isCumulatedReport = false) {
		const requestBody = {};

		const startStateId = isCumulatedReport
			? `${commonDefines.AdapterDatapointIDs.Reports}.${commonDefines.CommonDeviceStateIDs.PowerConsumptionReportStartDate}`
			: `${commonDefines.AdapterDatapointIDs.Devices}.${this.id}.${commonDefines.AdapterDatapointIDs.Reports}.${commonDefines.CommonDeviceStateIDs.PowerConsumptionReportStartDate}`;
		const startDateObj = await this.adapter.getStateAsync(startStateId);
		let startDate = startDateObj == null || startDateObj.val == null ? "" : startDateObj.val;

		const endStateId = isCumulatedReport
			? `${commonDefines.AdapterDatapointIDs.Reports}.${commonDefines.CommonDeviceStateIDs.PowerConsumptionReportEndDate}`
			: `${commonDefines.AdapterDatapointIDs.Devices}.${this.id}.${commonDefines.AdapterDatapointIDs.Reports}.${commonDefines.CommonDeviceStateIDs.PowerConsumptionReportEndDate}`;
		const endDateObj = await this.adapter.getStateAsync(endStateId);
		let endDate = endDateObj == null || endDateObj.val == null ? "" : endDateObj.val;

		if (startDate == "") {
			this.adapter.log.warn(
				"No valid start date was provided (format: YYYY-MM-DD). Defaulting to 6 months prior.",
			);
			const d = new Date();
			d.setMonth(d.getMonth() - 6);
			startDate = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
		}

		const parsedStartDate = startDate.split("-");
		if (
			parsedStartDate.length != 3 ||
			parsedStartDate[0].length != 4 ||
			parsedStartDate[1].length > 2 ||
			parsedStartDate[2].length > 2
		) {
			this.adapter.log.warn(
				"No valid start date was provided (format: YYYY-MM-DD). Defaulting to 6 months prior.",
			);
			const d = new Date();
			d.setMonth(d.getMonth() - 6);
			startDate = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
		}

		if (endDate == "") {
			this.adapter.log.warn("No valid end date was provided (format: YYYY-MM-DD). Defaulting to today.");
			const d = new Date();
			endDate = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
		}

		const parsedEndDate = endDate.split("-");
		if (
			parsedEndDate.length != 3 ||
			parsedEndDate[0].length != 4 ||
			parsedEndDate[1].length > 2 ||
			parsedEndDate[2].length > 2
		) {
			this.adapter.log.warn("No valid end date was provided (format: YYYY-MM-DD). Defaulting to today.");
			const d = new Date();
			endDate = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
		}

		requestBody.DeviceId = this.id;
		requestBody.FromDate = `${startDate}T00:00:00`;
		requestBody.ToDate = `${endDate}T00:00:00`;
		requestBody.UseCurrency = false;

		return requestBody;
	}

	async toggleTimerState(enableTimer) {
		const url = "https://app.melcloud.com/Mitsubishi.Wifi.Client/Timer";
		const options = {
			httpsAgent: this.platform.customHttpsAgent,
			headers: {
				Host: "app.melcloud.com",
				"X-MitsContextKey": this.platform.contextKey,
				"Content-Type": "application/json; charset=utf-8",
			},
		};
		const response = await Axios.get(`${url}/Get2?deviceId=${this.id}`, options);
		if (response?.status !== HttpStatus.StatusCodes.OK || typeof response.data?.Enabled !== "boolean") {
			throw new Error("Missing timer status");
		}
		const data = response.data;
		this.confirmedTimer = data.Enabled;
		if (enableTimer !== data.Enabled) {
			if (!data.Seasons?.[0]?.Events?.length) {
				this.adapter.log.warn(`No timer events for ${this.id}. Set them in MELCloud first.`);
			} else {
				const body = JSON.stringify({ ...data, Devices: this.id, TimerEnabled: enableTimer, SkipPage1: true });
				const result = await Axios.post(`${url}/SetAta2`, body, options);
				if (result?.status !== HttpStatus.StatusCodes.OK || result.data?.Success !== true) {
					throw new Error("Timer change rejected");
				}
				this.confirmedTimer = enableTimer;
			}
		}
		this.timerToggle = this.confirmedTimer;
		await this.adapter.setStateChangedAsync(
			`${commonDefines.AdapterDatapointIDs.Devices}.${this.id}.${commonDefines.AdapterDatapointIDs.Control}.${commonDefines.CommonDeviceStateIDs.TimerToogle}`,
			this.timerToggle,
			true,
		);
	}
}

module.exports = MelcloudBaseDevice;
