// smart-home-automation-api/src/services/device.service.ts
import Device from "../models/Device";
import { IDevice } from "../models/Device";
import { CustomError } from "../middleware/error.middleware";
import logger from "../utils/logger";
import { Types } from "mongoose";
import { emitToHousehold } from "../realtime/socket";
import { getMembership } from "./access.service";
import { publishCommand } from "./mqtt.service";

// Create a new device
export const createDevice = async (
  name: string,
  type: string,
  householdId: string,
  ownerId: string,
  data?: Record<string, unknown>,
): Promise<IDevice> => {
  const householdObjectId = new Types.ObjectId(householdId);
  const ownerObjectId = new Types.ObjectId(ownerId);

  await getMembership(ownerId, householdId);

  const device = new Device({
    name,
    type,
    household: householdObjectId,
    owner: ownerObjectId,
    data: data || {},
  });

  await device.save();
  logger.info(
    `New device '${device.name}' (${device.type}) created in household ${householdId}.`,
  );

  // NEW: Emit a real-time event to all household members
  emitToHousehold("device:new", device.household, device);

  return device;
};

// Get all devices for a specific household
export const getDevicesByHousehold = async (
  householdId: string,
  userId: string,
): Promise<IDevice[]> => {
  const householdObjectId = new Types.ObjectId(householdId);

  await getMembership(userId, householdId);

  const devices = await Device.find({ household: householdObjectId });
  logger.info(
    `Fetched ${devices.length} devices for household ${householdId}.`,
  );
  return devices;
};

// Get a single device by ID
export const getDeviceById = async (
  deviceId: string,
  userId: string,
): Promise<IDevice> => {
  const device = await Device.findById(deviceId); // Populate household name for context
  if (!device) {
    throw new CustomError("Device not found.", 404);
  }

  await getMembership(userId, device.household.toString());

  logger.info(`Fetched device '${device.name}' for user ${userId}.`);
  return device;
};

// Update a device
export const updateDevice = async (
  deviceId: string,
  userId: string,
  updateData: Partial<IDevice>,
): Promise<IDevice> => {
  const device = await Device.findById(deviceId);
  if (!device) {
    throw new CustomError("Device not found.", 404);
  }

  await getMembership(userId, device.household.toString());

  // Determine the changes to send as a command.
  // We only want to send the 'data' field.
  const commandPayload = updateData.data;

  // Senior Insight: Send the command FIRST to the device via MQTT.
  // We should not update the database with the new state until the device
  // confirms the change by publishing a status update.
  if (commandPayload) {
    publishCommand(device.household, device._id, commandPayload);

    // For this example, we will immediately update the database to show a "pending" state.
    // In a real-world scenario, you would wait for the MQTT status message from the device
    // before making a permanent change to the database.
    const updatedDevice = await Device.findOneAndUpdate(
      { _id: deviceId },
      { $set: { data: commandPayload, status: "pending" } }, // A 'pending' status is good practice
      { new: true, runValidators: true },
    );
    if (!updatedDevice) {
      throw new CustomError("Failed to update device.", 500);
    }
    logger.info(
      `Device '${updatedDevice.name}' command sent via MQTT by user ${userId}.`,
    );

    // We emit the 'pending' status via WebSocket so the frontend knows the command was sent.
    emitToHousehold("device:update", updatedDevice.household, updatedDevice);

    // Return the updated device with the pending status
    return updatedDevice;
  }

  // If there's no data to update, handle it normally.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { household, owner, ...safeUpdateData } = updateData;
  const updatedDevice = await Device.findOneAndUpdate(
    { _id: deviceId },
    { $set: safeUpdateData },
    { new: true, runValidators: true },
  );

  if (!updatedDevice) {
    throw new CustomError("Failed to update device.", 500);
  }

  logger.info(`Device '${updatedDevice.name}' updated by user ${userId}.`);
  emitToHousehold("device:update", updatedDevice.household, updatedDevice);
  return updatedDevice;
};

// Delete a device
export const deleteDevice = async (
  deviceId: string,
  userId: string,
): Promise<void> => {
  const device = await Device.findById(deviceId);
  if (!device) {
    throw new CustomError("Device not found.", 404);
  }

  await getMembership(userId, device.household.toString());

  const result = await Device.deleteOne({ _id: deviceId });
  if (result.deletedCount === 0) {
    throw new CustomError("Device not found or failed to delete.", 500);
  }

  logger.info(`Device '${device.name}' deleted by user ${userId}.`);
};
