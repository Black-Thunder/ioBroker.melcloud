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

let pollingJob = null; // runs at user-defined interval to update data from MELCloud
let contextKeyInvalidationTimeout = null; // fixed timeout to update context key from MELCloud
const contextKeyInvalidationTimer = 12 * 60 * 60 * 1000; // time (in ms) after which a new context key should be obtained
const missingDeviceThreshold = 3;
const maxRetries = 3; // number of connection retries when connection was lost
const retryInterval = 60 * 60 * 1000; // time (in ms) after which a new reconnection try should be made

class MelcloudPlatform {
	/**
	 * @param {ioBroker.Adapter & {
	 *     setAdapterConnectionState: (isConnected: boolean) => Promise<void>,
	 * 	   deleteMelDevice: (deviceId: number) => Promise<void>,
	 *     deviceObjects: Array<any>,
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
		this.refreshingDevices = false;
		this.stopped = false;
		this.isConnected = false;
		this.retryCounter = 0;
		this.customHttpsAgent = adapter.config.ignoreSslErrors ? new Https.Agent({ rejectUnauthorized: false }) : null;
	}

	async GetContextKey(callback, callback2) {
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

		Axios({
			url: loginUrl,
			method: "POST",
			data: formData,
			httpsAgent: this.customHttpsAgent,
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
		})
			.then(response => {
				if (!response) {
					this.adapter.log.error(`There was a problem receiving the response from: ${loginUrl}`);
					this.missingDevices.clear();
					this.isConnected = false;
					this.adapter.setAdapterConnectionState(false);
				} else {
					const statusCode = response.status;
					this.adapter.log.debug(`Received response from: ${loginUrl} (status code: ${statusCode})`);

					if (statusCode != HttpStatus.StatusCodes.OK) {
						this.missingDevices.clear();
						this.isConnected = false;
						this.adapter.setAdapterConnectionState(false);
						this.adapter.log.error(`Invalid HTTP status code (${statusCode}). Login failed!`);
						return;
					}

					const responseData = response.data;

					if (responseData.LoginData == null) {
						let errText = `Login failed (error code: ${Number.isSafeInteger(responseData.ErrorId) ? responseData.ErrorId : "unknown"})! Error message: `;
						switch (responseData.ErrorId) {
							case 1:
								errText +=
									"Incorrect username and/or password. Verify your credentials in the adapter settings.";
								break;
							case 6:
								errText +=
									"Too many failed login attempts, account is temporarily locked (max. 60min). Try again later.";
								break;
							default:
								errText += "Check your MELCloud account and try again later.";
								break;
						}
						this.adapter.log.error(errText);
						this.missingDevices.clear();
						this.isConnected = false;
						this.adapter.setAdapterConnectionState(false);
					} else {
						this.useFahrenheit = responseData.LoginData.UseFahrenheit;
						this.contextKey = responseData.LoginData.ContextKey;

						contextKeyInvalidationTimeout = this.adapter.setTimeout(() => {
							this.adapter.log.debug(`Context key invalidated. Getting a new one for the next request.`);
							this.GetContextKey(); // only get new context key without refreshing device data
						}, contextKeyInvalidationTimer);

						this.isConnected = true;
						this.adapter.setAdapterConnectionState(true);
						this.adapter.log.debug(`MELCloud login successful.`);

						callback && this.GetDevices(callback, callback2);
					}
				}
			})
			.catch(error => {
				this.adapter.log.error(`There was a problem sending login to: ${loginUrl} (${describeError(error)})`);

				if (error.response && error.response.status && error.response.status == 429) {
					this.adapter.log.error(
						"You have probably been rate limited by the MELCloud servers because of too much requests. Stop the adapter for a few hours, increase the polling interval in the settings and try again later.",
					);
				}

				this.missingDevices.clear();
				this.isConnected = false;
				this.adapter.setAdapterConnectionState(false);
			});
	}

	async GetDevices(callback, callback2) {
		if (this.refreshingDevices || this.stopped) {
			return;
		}
		this.refreshingDevices = true;
		try {
			const response = await Axios.get("https://app.melcloud.com/Mitsubishi.Wifi.Client/User/ListDevices", {
				httpsAgent: this.customHttpsAgent,
				headers: { Host: "app.melcloud.com", "X-MitsContextKey": this.contextKey },
			});
			if (this.stopped) {
				return;
			}
			if (response?.status !== HttpStatus.StatusCodes.OK) {
				this.adapter.log.error("MELCloud device request failed. Keeping existing devices.");
				this.isConnected = false;
				await this.adapter.setAdapterConnectionState(false);
				this.missingDevices.clear();
				return;
			}
			this.isConnected = true;
			await this.adapter.setAdapterConnectionState(true);
			const snapshot = this.collectDevices(response.data);
			if (!snapshot?.devices.length) {
				this.missingDevices.clear();
				this.adapter.log.warn("Empty or incomplete MELCloud device list. Keeping existing devices.");
				return;
			}
			await callback(snapshot.devices, snapshot.complete);
		} catch (error) {
			this.missingDevices.clear();
			if (this.stopped) {
				return;
			}
			this.adapter.log.error(`Failed to refresh MELCloud devices (${describeError(error)}).`);
			if (error?.response?.status === 429) {
				this.adapter.log.error("MELCloud rate limit reached. Increase the polling interval.");
			}
			this.isConnected = false;
			await this.adapter.setAdapterConnectionState(false);
		} finally {
			this.refreshingDevices = false;
			// A bad first snapshot must not prevent subsequent polls.
			if (!this.stopped && callback2) {
				callback2();
			}
		}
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
			await device.CreateAndSave();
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

	startPolling() {
		let jobInterval = this.adapter.config.pollingInterval * 60000 + Math.floor(Math.random() * 5 * 1000);

		const updateData = async () => {
			jobInterval = this.adapter.config.pollingInterval * 60000 + Math.floor(Math.random() * 5 * 1000);

			this.GetDevices(this.CreateAndSaveDevices.bind(this));

			if (this.isConnected) {
				this.retryCounter = 0;
				pollingJob = this.adapter.setTimeout(updateData, jobInterval);
			} else {
				if (this.retryCounter < maxRetries) {
					this.retryCounter++;
					this.adapter.log.warn(
						`Connection to MELCloud lost - reconnecting (try ${this.retryCounter} of ${maxRetries})...`,
					);
					pollingJob = this.adapter.setTimeout(updateData, jobInterval);
				} else {
					this.retryCounter = 0;
					this.adapter.log.error(
						"Connection to MELCloud lost, polling temporarily disabled! Trying again in one hour.",
					);
					pollingJob = this.adapter.setTimeout(updateData, retryInterval);
				}
			}
		};

		pollingJob = this.adapter.setTimeout(updateData, jobInterval);
	}

	stopPolling() {
		this.stopped = true;
		this.missingDevices.clear();
		this.adapter.clearTimeout(pollingJob);
		this.adapter.log.debug("Cleared polling timer.");
	}

	stopContextKeyInvalidation() {
		this.adapter.clearTimeout(contextKeyInvalidationTimeout);
		this.adapter.log.debug("Cleared context key invalidation timer.");
	}
}

exports.MelCloudPlatform = MelcloudPlatform;
