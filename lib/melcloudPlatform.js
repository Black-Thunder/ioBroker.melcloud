"use strict";

const { describeError } = require("./safeLog");

const FormData = require("form-data");
const MelCloudAtaDevice = require("./melcloudAtaDevice");
const MelCloudAtwDevice = require("./melcloudAtwDevice");
const MelCloudErvDevice = require("./melcloudErvDevice");
const commonDefines = require("./commonDefines");
const HttpStatus = require("http-status-codes");
const Axios = require("axios");
const Https = require("node:https");

const hour = 3600000;
const sessionLifetime = 12 * hour;
const missingDeviceThreshold = 3;
const requestTimeout = 30000;

function rateLimitDelay(response) {
	const header = response?.headers?.["retry-after"];
	const delay = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
	return Number.isFinite(delay) && delay > 0 ? delay : hour;
}

class MelcloudPlatform {
	/**
	 * @param {ioBroker.Adapter & {
	 *     setAdapterConnectionState: (isConnected: boolean) => Promise<void>,
	 * 	   deleteMelDevice: (deviceId: number) => Promise<void>,
	 *     deviceObjects: Array<MelCloudAtaDevice.MelCloudDevice | MelCloudAtwDevice.MelCloudDevice | MelCloudErvDevice.MelCloudDevice>,
	 *     currentKnownDeviceIDs: Array<number>
	 * }} adapter
	 * @param {{login: string, password: string}} credentials
	 */
	constructor(adapter, credentials) {
		this.adapter = adapter;
		this.language = adapter.config.melCloudLanguage;
		this.username = credentials.login;
		this.password = credentials.password;
		this.contextKey = "";
		this.useFahrenheit = false;
		this.missingDevices = new Map();
		this.running = false;
		this.abortController = new AbortController();
		this.timer = undefined;
		this.nextPoll = 0;
		this.renewAt = 0;
		this.retryAt = 0;
		this.blockedUntil = 0;
		this.accountLockedUntil = 0;
		this.invalidCredentials = false;
		this.interval = Math.max(5, Number(adapter.config.pollingInterval) || 5) * 60000;
		this.stopped = false;
		this.isConnected = false;
		this.retryCounter = 0;
		this.customHttpsAgent = adapter.config.ignoreSslErrors ? new Https.Agent({ rejectUnauthorized: false }) : null;
	}

	async GetContextKey() {
		this.adapter.log.debug("Fetching context key...");

		// Login
		const loginUrl = "https://app.melcloud.com/Mitsubishi.Wifi.Client/Login/ClientLogin";
		const formData = new FormData();
		formData.append("AppVersion", "1.35.1.0");
		formData.append("CaptchaResponse", "");
		formData.append("Email", this.username);
		formData.append("Language", this.language);
		formData.append("Password", this.password);
		formData.append("Persist", "true");

		const response = await Axios({
			...this.requestOptions(),
			url: loginUrl,
			method: "POST",
			data: formData,
			headers: {
				Authority: "app.melcloud.com",
				Accept: "application/json, text/javascript, */*; q=0.01",
				"Accept-Language": "de-DE,de;q=0.9,en-DE;q=0.8,en;q=0.7,en-US;q=0.6,la;q=0.5",
				Origin: "https://app.melcloud.com/",
				Referer: "https://app.melcloud.com/",
				"Sec-Fetch-Mode": "cors",
				"User-Agent":
					"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36",
				"X-Requested-With": "XMLHttpRequest",
			},
		});
		if (this.stopped) {
			return;
		}
		const login = response?.data?.LoginData;
		if (
			response?.status !== HttpStatus.StatusCodes.OK ||
			typeof login?.ContextKey !== "string" ||
			!login.ContextKey.trim()
		) {
			const code = response?.data?.ErrorId;
			this.invalidCredentials = code === 1;
			if (code === 6) {
				this.blockedUntil = Date.now() + hour;
				this.accountLockedUntil = this.blockedUntil;
			}
			const reason = this.invalidCredentials
				? "Check the configured username and password."
				: code === 6
					? "Account temporarily locked. Waiting at least one hour."
					: "Check the MELCloud account.";
			if (!this.retryCounter || this.invalidCredentials || code === 6) {
				this.adapter.log.error(
					`Login failed (error code: ${Number.isSafeInteger(code) ? code : "unknown"}). ${reason}`,
				);
			}
			throw new Error("Login failed");
		}
		this.useFahrenheit = login.UseFahrenheit;
		this.contextKey = login.ContextKey;
		this.renewAt = Date.now() + sessionLifetime;
		this.adapter.log.debug("MELCloud login successful.");
	}

	requestOptions() {
		return {
			httpsAgent: this.customHttpsAgent,
			timeout: requestTimeout,
			signal: AbortSignal.any([this.abortController.signal, AbortSignal.timeout(requestTimeout)]),
		};
	}

	/**
	 * @param {string} url
	 * @param {string} [body] Serialized JSON for POST requests.
	 */
	async request(url, body = undefined) {
		if (this.stopped || this.invalidCredentials || Date.now() < this.blockedUntil || !this.contextKey) {
			throw new Error("MELCloud session unavailable");
		}
		const key = this.contextKey;
		const options = {
			...this.requestOptions(),
			headers: {
				Host: "app.melcloud.com",
				"X-MitsContextKey": key,
				"Content-Type": "application/json; charset=utf-8",
			},
		};
		try {
			const response = body === undefined ? await Axios.get(url, options) : await Axios.post(url, body, options);
			if (this.stopped) {
				throw new Error("Adapter stopped");
			}
			if (typeof response.data === "string" && /^\s*<(?:!doctype html|html)/i.test(response.data)) {
				throw Object.assign(new Error("Session expired"), { response: { status: 401 } });
			}
			if (!this.running && key === this.contextKey && Date.now() >= this.blockedUntil) {
				await this.setConnected(true);
			}
			return response;
		} catch (error) {
			const status = error?.response?.status;
			if (!this.stopped && (status === 429 || ((status === 401 || status === 403) && key === this.contextKey))) {
				if (status === 429 && this.running) {
					this.blockedUntil = Math.max(this.blockedUntil, Date.now() + rateLimitDelay(error.response));
				} else if (status !== 429) {
					this.contextKey = "";
					this.renewAt = 0;
				}
				if (!this.running) {
					try {
						await this.handleFailure(error);
					} finally {
						this.schedule();
					}
				}
			}
			throw error;
		}
	}

	async GetDevices(callback) {
		const response = await this.request("https://app.melcloud.com/Mitsubishi.Wifi.Client/User/ListDevices");
		if (response.status !== HttpStatus.StatusCodes.OK) {
			throw new Error("Device request failed");
		}
		const snapshot = this.collectDevices(response.data);
		if (!snapshot) {
			throw new Error("Invalid device list");
		}
		if (!snapshot.devices.length) {
			this.missingDevices.clear();
			this.adapter.log.debug("Empty MELCloud device list. Keeping existing devices.");
			return;
		}
		await callback(snapshot.devices, snapshot.complete);
	}

	// Stage the whole snapshot before replacing the active devices or counting absences.
	collectDevices(buildings) {
		if (!Array.isArray(buildings)) {
			return null;
		}
		const foundDevices = [];
		const seen = new Set();
		for (const building of buildings) {
			const structure = building?.Structure;
			if (
				!Number.isSafeInteger(building?.ID) ||
				building.ID <= 0 ||
				!Array.isArray(structure?.Floors) ||
				!Array.isArray(structure.Areas)
			) {
				return null;
			}
			const nodes = [structure, ...structure.Areas];
			for (const floor of structure.Floors) {
				if (!Array.isArray(floor?.Areas)) {
					return null;
				}
				nodes.push(floor, ...floor.Areas);
			}
			for (const node of nodes) {
				if (!Array.isArray(node?.Devices)) {
					return null;
				}
				for (const item of node.Devices) {
					const id = item?.DeviceID;
					if (
						!Number.isSafeInteger(id) ||
						id <= 0 ||
						seen.has(id) ||
						!Number.isInteger(item?.Device?.DeviceType)
					) {
						return null;
					}
					seen.add(id);
				}
				this.CreateDevices(building, node.Devices, foundDevices);
			}
		}
		// Unsupported device types must never be treated as removed devices.
		return { devices: foundDevices, complete: seen.size === foundDevices.length };
	}

	CreateDevices(building, devices, foundDevices) {
		for (let d = 0; d < devices.length; d++) {
			const deviceJson = devices[d];
			const deviceType = deviceJson.Device.DeviceType;

			switch (deviceType) {
				case commonDefines.DeviceTypes.AirToAir:
					this.CreateAtaDevice(building, deviceJson, foundDevices);
					break;
				case commonDefines.DeviceTypes.AirToWater:
					this.CreateAtwDevice(building, deviceJson, foundDevices);
					break;
				case commonDefines.DeviceTypes.EnergyRecoveryVentilation:
					this.CreateErvDevice(building, deviceJson, foundDevices);
					break;
				default:
					this.adapter.log.error(
						`Received unknown device type '${deviceType}'. Please report this to the developer!`,
					);
					break;
			}
		}
	}

	CreateAtaDevice(building, deviceJson, foundDevices) {
		const newDevice = new MelCloudAtaDevice.MelCloudDevice(this.adapter, this);

		// "info"
		newDevice.id = deviceJson.DeviceID;
		newDevice.name = deviceJson.DeviceName;
		newDevice.serialNumber = deviceJson.SerialNumber;
		newDevice.macAddress = deviceJson.MacAddress;
		newDevice.buildingId = building.ID;
		newDevice.floorId = deviceJson.FloorID;
		newDevice.canCool = deviceJson.Device.CanCool;
		newDevice.canDry = deviceJson.Device.CanDry;
		newDevice.canHeat = deviceJson.Device.CanHeat;
		newDevice.minTempCoolDry = deviceJson.Device.MinTempCoolDry;
		newDevice.maxTempCoolDry = deviceJson.Device.MaxTempCoolDry;
		if (newDevice.canHeat) {
			newDevice.minTempHeat = deviceJson.Device.MinTempHeat;
		}
		if (newDevice.canHeat) {
			newDevice.maxTempHeat = deviceJson.Device.MaxTempHeat;
		}
		newDevice.minTempAuto = deviceJson.Device.MinTempAutomatic;
		newDevice.maxTempAuto = deviceJson.Device.MaxTempAutomatic;
		newDevice.roomTemp = deviceJson.Device.RoomTemperature;
		newDevice.actualFanSpeed = deviceJson.Device.ActualFanSpeed;
		newDevice.numberOfFanSpeeds = deviceJson.Device.NumberOfFanSpeeds;
		newDevice.lastCommunication = deviceJson.Device.LastTimeStamp;
		newDevice.deviceOnline = !deviceJson.Device.Offline;
		newDevice.deviceHasError = deviceJson.Device.HasError;
		newDevice.errorMessages = deviceJson.Device.ErrorMessages;
		newDevice.errorCode = deviceJson.Device.ErrorCode;

		// "control"
		newDevice.power = deviceJson.Device.Power;
		newDevice.operationMode = deviceJson.Device.OperationMode;
		newDevice.targetTemp = deviceJson.Device.SetTemperature;
		newDevice.fanSpeed = deviceJson.Device.FanSpeed;
		newDevice.vaneVerticalDirection = deviceJson.Device.VaneVerticalDirection;
		newDevice.vaneHorizontalDirection = deviceJson.Device.VaneHorizontalDirection;

		this.adapter.log.debug(`Got ATA device from cloud: ${deviceJson.DeviceID}`);
		foundDevices.push(newDevice);
	}

	CreateAtwDevice(building, deviceJson, foundDevices) {
		const newDevice = new MelCloudAtwDevice.MelCloudDevice(this.adapter, this);

		// "info"
		newDevice.id = deviceJson.DeviceID;
		newDevice.name = deviceJson.DeviceName;
		newDevice.serialNumber = deviceJson.SerialNumber;
		newDevice.macAddress = deviceJson.MacAddress;
		newDevice.buildingId = building.ID;
		newDevice.floorId = deviceJson.FloorID;
		newDevice.canCool = deviceJson.Device.CanCool;
		newDevice.canHeat = deviceJson.Device.CanHeat;
		newDevice.hasZone2 = deviceJson.Device.HasZone2;
		newDevice.roomTemperatureZone1 = deviceJson.Device.RoomTemperatureZone1;
		if (newDevice.hasZone2) {
			newDevice.roomTemperatureZone2 = deviceJson.Device.RoomTemperatureZone2;
		}
		newDevice.mixingTankWaterTemperature = deviceJson.Device.MixingTankWaterTemperature;
		newDevice.condensingTemperature = deviceJson.Device.CondensingTemperature;
		newDevice.outdoorTemperature = deviceJson.Device.OutdoorTemperature;
		newDevice.flowTemperature = deviceJson.Device.FlowTemperature;
		newDevice.flowTemperatureZone1 = deviceJson.Device.FlowTemperatureZone1;
		if (newDevice.hasZone2) {
			newDevice.flowTemperatureZone2 = deviceJson.Device.FlowTemperatureZone2;
		}
		newDevice.flowTemperatureBoiler = deviceJson.Device.FlowTemperatureBoiler;
		newDevice.returnTemperature = deviceJson.Device.ReturnTemperature;
		newDevice.returnTemperatureZone1 = deviceJson.Device.ReturnTemperatureZone1;
		if (newDevice.hasZone2) {
			newDevice.ReturnTemperatureZone2 = deviceJson.Device.ReturnTemperatureZone2;
		}
		newDevice.returnTemperatureBoiler = deviceJson.Device.ReturnTemperatureBoiler;
		newDevice.tankWaterTemperature = deviceJson.Device.TankWaterTemperature;
		newDevice.heatPumpFrequency = deviceJson.Device.HeatPumpFrequency;
		newDevice.operationState = deviceJson.Device.OperationMode;
		newDevice.lastCommunication = deviceJson.Device.LastTimeStamp;
		newDevice.deviceOnline = !deviceJson.Device.Offline;
		newDevice.deviceHasError = deviceJson.Device.HasError;
		newDevice.errorMessages = deviceJson.Device.ErrorMessages;
		newDevice.errorCode = deviceJson.Device.ErrorCode;

		// "control"
		newDevice.power = deviceJson.Device.Power;
		newDevice.forcedHotWaterMode = deviceJson.Device.ForcedHotWaterMode;
		newDevice.operationModeZone1 = deviceJson.Device.OperationModeZone1;
		if (newDevice.hasZone2) {
			newDevice.operationModeZone2 = deviceJson.Device.OperationModeZone2;
		}
		newDevice.setTankWaterTemperature = deviceJson.Device.SetTankWaterTemperature;
		newDevice.setTemperatureZone1 = deviceJson.Device.SetTemperatureZone1;
		if (newDevice.hasZone2) {
			newDevice.setTemperatureZone2 = deviceJson.Device.SetTemperatureZone2;
		}
		newDevice.setHeatFlowTemperatureZone1 = deviceJson.Device.SetHeatFlowTemperatureZone1;
		if (newDevice.hasZone2) {
			newDevice.setHeatFlowTemperatureZone2 = deviceJson.Device.SetHeatFlowTemperatureZone2;
		}
		newDevice.setCoolFlowTemperatureZone1 = deviceJson.Device.SetCoolFlowTemperatureZone1;
		if (newDevice.hasZone2) {
			newDevice.setCoolFlowTemperatureZone2 = deviceJson.Device.SetCoolFlowTemperatureZone2;
		}

		this.adapter.log.debug(`Got ATW device from cloud: ${deviceJson.DeviceID}`);
		foundDevices.push(newDevice);
	}

	CreateErvDevice(building, deviceJson, foundDevices) {
		const newDevice = new MelCloudErvDevice.MelCloudDevice(this.adapter, this);

		// "info"
		newDevice.id = deviceJson.DeviceID;
		newDevice.name = deviceJson.DeviceName;
		newDevice.serialNumber = deviceJson.SerialNumber;
		newDevice.macAddress = deviceJson.MacAddress;
		newDevice.buildingId = building.ID;
		newDevice.floorId = deviceJson.FloorID;
		newDevice.minTempCoolDry = deviceJson.Device.MinTempCoolDry;
		newDevice.maxTempCoolDry = deviceJson.Device.MaxTempCoolDry;
		newDevice.minTempHeat = deviceJson.Device.MinTempHeat;
		newDevice.maxTempHeat = deviceJson.Device.MaxTempHeat;
		newDevice.minTempAuto = deviceJson.Device.MinTempAutomatic;
		newDevice.maxTempAuto = deviceJson.Device.MaxTempAutomatic;
		newDevice.roomTemp = deviceJson.Device.RoomTemperature;
		newDevice.outdoorTemp = deviceJson.Device.OutdoorTemperature;
		newDevice.actualSupplyFanSpeed = deviceJson.Device.ActualSupplyFanSpeed;
		newDevice.actualExhaustFanSpeed = deviceJson.Device.ActualExhaustFanSpeed;
		newDevice.numberOfFanSpeeds = deviceJson.Device.NumberOfFanSpeeds;
		newDevice.lastCommunication = deviceJson.Device.LastTimeStamp;
		newDevice.deviceOnline = !deviceJson.Device.Offline;
		newDevice.deviceHasError = deviceJson.Device.HasError;
		newDevice.errorMessages = deviceJson.Device.ErrorMessages;
		newDevice.errorCode = deviceJson.Device.ErrorCode;

		// "control"
		newDevice.power = deviceJson.Device.Power;
		newDevice.operationMode = deviceJson.Device.OperationMode;
		newDevice.fanSpeed = deviceJson.Device.SetFanSpeed;

		this.adapter.log.debug(`Got ERV device from cloud: ${deviceJson.DeviceID}`);
		foundDevices.push(newDevice);
	}

	async CreateAndSaveDevices(newDevices, complete) {
		if (!newDevices.length || this.stopped) {
			this.missingDevices.clear();
			return;
		}
		for (const device of newDevices) {
			if (this.stopped) {
				return;
			}
			await device.CreateAndSave();
			if (this.stopped) {
				return;
			}
			await device.UpdateDeviceData("ALL");
		}
		if (this.stopped) {
			return;
		}
		this.adapter.deviceObjects = newDevices;
		const present = new Set(newDevices.map(device => device.id));
		const known = new Set([...this.adapter.currentKnownDeviceIDs, ...present]);
		this.adapter.currentKnownDeviceIDs = [...known];
		if (!complete) {
			this.missingDevices.clear();
			return;
		}
		for (const id of known) {
			if (present.has(id)) {
				this.missingDevices.delete(id);
				continue;
			}
			const count = (this.missingDevices.get(id) ?? 0) + 1;
			this.missingDevices.set(id, count);
			if (count < missingDeviceThreshold || this.stopped) {
				continue;
			}
			await this.adapter.deleteMelDevice(id);
			this.missingDevices.delete(id);
			this.adapter.currentKnownDeviceIDs = this.adapter.currentKnownDeviceIDs.filter(knownId => knownId !== id);
		}
	}

	async setConnected(connected) {
		if (this.stopped || this.isConnected === connected) {
			return;
		}
		await this.adapter.setAdapterConnectionState(connected);
		this.isConnected = connected;
	}

	async handleFailure(error) {
		this.missingDevices.clear();
		const status = error?.response?.status;
		if (status === 429) {
			this.blockedUntil = Math.max(this.blockedUntil, Date.now() + rateLimitDelay(error.response));
		}
		if (!this.invalidCredentials) {
			this.retryCounter++;
			const delay = this.retryCounter > 3 ? hour : this.interval * 2 ** (this.retryCounter - 1);
			this.retryAt = Date.now() + Math.max(this.interval, Math.min(hour, delay));
			if (this.retryCounter === 1 || this.retryCounter === 4 || status === 429) {
				const minutes = Math.ceil((Math.max(this.retryAt, this.blockedUntil) - Date.now()) / 60000);
				this.adapter.log.warn(
					`MELCloud unavailable (${describeError(error)}). Automatic requests paused for at least ${minutes} minutes.`,
				);
			}
		}
		await this.setConnected(false);
	}

	async runCycle() {
		if (this.running || this.stopped || this.invalidCredentials) {
			return;
		}
		this.running = true;
		try {
			if (Date.now() < Math.max(this.retryAt, this.blockedUntil)) {
				return;
			}
			if (!this.contextKey || Date.now() >= this.renewAt) {
				this.contextKey = "";
				try {
					await this.GetContextKey();
				} catch (error) {
					if (error?.response?.status === 401) {
						this.invalidCredentials = true;
						this.adapter.log.error("MELCloud rejected the login (HTTP 401). Check your credentials.");
					}
					throw error;
				}
			}
			if (this.stopped) {
				return;
			}
			if (Date.now() >= this.nextPoll) {
				await this.GetDevices(this.CreateAndSaveDevices.bind(this));
				if (this.stopped) {
					return;
				}
				this.nextPoll = this.adapter.config.enablePolling
					? Date.now() + this.interval + Math.floor(Math.random() * 5000)
					: Infinity;
			}
			if (!this.contextKey || Date.now() < this.blockedUntil) {
				throw new Error("Session unavailable");
			}
			this.retryCounter = 0;
			this.retryAt = 0;
			await this.setConnected(true);
		} catch (error) {
			if (!this.stopped) {
				await this.handleFailure(error);
			}
		} finally {
			this.running = false;
			this.schedule();
		}
	}

	schedule() {
		if (this.stopped || this.invalidCredentials || this.running) {
			return;
		}
		if (this.timer !== undefined) {
			this.adapter.clearTimeout(this.timer);
		}
		const due = Math.max(this.blockedUntil, this.retryAt, Math.min(this.nextPoll, this.renewAt));
		this.timer = this.adapter.setTimeout(
			() => {
				this.timer = undefined;
				return this.runCycle().catch(error =>
					this.adapter.log.error(`MELCloud scheduling failed (${describeError(error)}).`),
				);
			},
			Math.min(2147483647, Math.max(0, due - Date.now())),
		);
	}

	stopPolling() {
		this.stopped = true;
		this.abortController.abort();
		this.contextKey = "";
		this.missingDevices.clear();
		if (this.timer !== undefined) {
			this.adapter.clearTimeout(this.timer);
		}
		this.timer = undefined;
		this.customHttpsAgent?.destroy();
	}
}

exports.MelCloudPlatform = MelcloudPlatform;
