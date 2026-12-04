/* eslint-disable @typescript-eslint/no-explicit-any */
// smart-home-automation-api/src/services/mqtt.service.ts
import crypto from "crypto";
import Aedes from "aedes";
import { Client } from "aedes";
import * as net from "net";
import * as mqtt from "mqtt";
import { Types } from "mongoose";
import { z } from "zod";
import logger from "../utils/logger";
import Device from "../models/Device";
import { env } from "../config/env";
import { emitToHousehold } from "../realtime/socket";

const MQTT_PORT = 1883;
const STATUS_FILTER = "smarthome/household/+/device/+/status";
const internalUsername = env.IS_PROD
  ? env.MQTT_USERNAME
  : env.MQTT_USERNAME || `smarthome-internal-${crypto.randomUUID()}`;
const internalPassword = env.IS_PROD
  ? env.MQTT_PASSWORD
  : env.MQTT_PASSWORD || crypto.randomBytes(32).toString("base64url");

type MqttIdentity =
  | { kind: "service" }
  | { kind: "device"; householdId: string; deviceId: string };

const identities = new Map<string, MqttIdentity>();
let aedesBroker: any;
let mqttClient: mqtt.MqttClient;

const getCommandTopic = (householdId: string, deviceId: string) =>
  `smarthome/household/${householdId}/device/${deviceId}/command`;

const getStatusTopic = (householdId: string, deviceId: string) =>
  `smarthome/household/${householdId}/device/${deviceId}/status`;

export const deviceMqttCredentials = (deviceId: string) => ({
  username: `device:${deviceId}`,
  password: crypto
    .createHmac("sha256", env.JWT_SECRET)
    .update(deviceId)
    .digest("base64url"),
});

const parseTopic = (topic: string) => {
  const match =
    /^smarthome\/household\/([^/]+)\/device\/([^/]+)\/(command|status)$/.exec(
      topic,
    );
  if (!match) return null;
  return {
    householdId: match[1],
    deviceId: match[2],
    action: match[3] as "command" | "status",
  };
};

const safeEqual = (left: string, right: string): boolean => {
  const leftHash = crypto.createHash("sha256").update(left).digest();
  const rightHash = crypto.createHash("sha256").update(right).digest();
  return crypto.timingSafeEqual(leftHash, rightHash);
};

const statusUpdateSchema = z
  .object({
    status: z.enum(["online", "offline", "unknown", "pending"]).optional(),
  })
  .passthrough();

export const handleStatusUpdate = async (
  householdId: string,
  deviceId: string,
  payload: unknown,
) => {
  if (
    !Types.ObjectId.isValid(householdId) ||
    !Types.ObjectId.isValid(deviceId)
  ) {
    return null;
  }
  const parsed = statusUpdateSchema.safeParse(payload);
  if (!parsed.success) {
    logger.warn("Rejected an invalid MQTT status payload.");
    return null;
  }
  const { status, ...data } = parsed.data;
  const device = await Device.findOne({
    _id: deviceId,
    household: householdId,
  });
  if (!device) {
    logger.warn(
      `Rejected a status update for a device outside household ${householdId}.`,
    );
    return null;
  }
  device.data = { ...device.data, ...data };
  if (status) device.status = status;
  await device.save();
  emitToHousehold("device:update", device.household, device);
  return device;
};

export const initializeMqttBroker = () => {
  if (env.MQTT_BIND_HOST === "0.0.0.0") {
    logger.warn(
      "MQTT_BIND_HOST is 0.0.0.0: the broker listens on all network interfaces.",
    );
  }
  aedesBroker = new Aedes();

  aedesBroker.authenticate = async (
    client: Client,
    username: Readonly<string | undefined>,
    password: Readonly<Buffer | undefined>,
    done: (error: Error | null, success: boolean | null) => void,
  ) => {
    try {
      if (
        username === internalUsername &&
        safeEqual(password?.toString() ?? "", internalPassword)
      ) {
        identities.set(client.id, { kind: "service" });
        done(null, true);
        return;
      }

      if (typeof username === "string" && username.startsWith("device:")) {
        const deviceId = username.slice("device:".length);
        if (Types.ObjectId.isValid(deviceId)) {
          const device = await Device.findOne(
            { _id: deviceId },
            "household",
          ).lean();
          const expected = deviceMqttCredentials(deviceId).password;
          if (device && safeEqual(password?.toString() ?? "", expected)) {
            identities.set(client.id, {
              kind: "device",
              householdId: device.household.toString(),
              deviceId,
            });
            done(null, true);
            return;
          }
        }
      }

      identities.delete(client.id);
      done(null, false);
    } catch (error) {
      done(error as Error, false);
    }
  };

  aedesBroker.authorizePublish = (
    client: Client | null,
    packet: { topic?: string },
    callback: (error?: Error | null) => void,
  ) => {
    const identity = client ? identities.get(client.id) : undefined;
    const parsed = parseTopic(packet.topic ?? "");
    if (!parsed || !identity) {
      callback(new Error("MQTT publish denied."));
      return;
    }
    if (
      (identity.kind === "service" && parsed.action === "command") ||
      (identity.kind === "device" &&
        parsed.action === "status" &&
        parsed.householdId === identity.householdId &&
        parsed.deviceId === identity.deviceId)
    ) {
      callback(null);
      return;
    }
    callback(new Error("MQTT publish denied."));
  };

  aedesBroker.authorizeSubscribe = (
    client: Client,
    subscription: { topic: string },
    callback: (error: Error | null, subscription?: unknown) => void,
  ) => {
    const identity = identities.get(client.id);
    const allowed =
      (identity?.kind === "service" && subscription.topic === STATUS_FILTER) ||
      (identity?.kind === "device" &&
        subscription.topic ===
          getCommandTopic(identity.householdId, identity.deviceId));
    if (!allowed) {
      callback(new Error("MQTT subscribe denied."));
      return;
    }
    callback(null, subscription);
  };

  aedesBroker.on("client", (client: Client) => {
    logger.info(`MQTT Client connected: ${client.id}`);
  });

  aedesBroker.on("clientDisconnect", (client: Client) => {
    identities.delete(client.id);
    logger.info(`MQTT Client disconnected: ${client.id}`);
  });

  const server = net.createServer(aedesBroker.handle);
  server.listen(MQTT_PORT, env.MQTT_BIND_HOST, () => {
    logger.info(`MQTT Broker is running on ${env.MQTT_BIND_HOST}:${MQTT_PORT}`);
    initializeMqttClient();
  });
};

const initializeMqttClient = () => {
  const host =
    env.MQTT_BIND_HOST === "0.0.0.0" ? "127.0.0.1" : env.MQTT_BIND_HOST;
  const clientUrl = `mqtt://${host}:${MQTT_PORT}`;
  mqttClient = mqtt.connect(clientUrl, {
    username: internalUsername,
    password: internalPassword,
  });

  mqttClient.on("connect", () => {
    logger.info("Internal MQTT client connected to broker.");
    mqttClient.subscribe(STATUS_FILTER, (err) => {
      if (err) {
        logger.error({ err }, "MQTT subscription error");
      } else {
        logger.info("Subscribed to device status topics");
      }
    });
  });

  mqttClient.on("message", async (topic, payload) => {
    try {
      const parsed = parseTopic(topic);
      if (!parsed || parsed.action !== "status") return;
      const data = JSON.parse(payload.toString());
      logger.info({ data }, `Received status update on topic ${topic}:`);
      await handleStatusUpdate(parsed.householdId, parsed.deviceId, data);
    } catch (error) {
      logger.error({ err: error }, "Error handling MQTT message");
    }
  });

  mqttClient.on("error", (error) => {
    logger.error({ err: error }, "MQTT Client Error");
  });
};

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const subscribeToAllDeviceStatusTopics = async () => {
  const devices = await Device.find({}, "household _id");
  const topics = devices.map((device: any) =>
    getStatusTopic(device.household.toString(), device._id.toString()),
  );
  if (topics.length > 0) {
    mqttClient.subscribe(topics, (err) => {
      if (err) {
        logger.error({ err }, "Failed to subscribe to status topics");
      } else {
        logger.info(`Subscribed to ${topics.length} device status topics.`);
      }
    });
  }
};

/**
 * Publishes a command to a specific device via MQTT.
 * @param householdId The ID of the household.
 * @param deviceId The ID of the device.
 * @param command The command payload to send.
 */
export const publishCommand = (
  householdId: Types.ObjectId,
  deviceId: Types.ObjectId,
  command: Partial<Record<string, unknown>>,
) => {
  if (!mqttClient || !mqttClient.connected) {
    logger.error("MQTT client not connected. Cannot publish command.");
    return;
  }
  const topic = getCommandTopic(householdId.toString(), deviceId.toString());
  mqttClient.publish(topic, JSON.stringify(command));
  logger.info(
    { command },
    `Published command to MQTT topic '${topic}' with payload:`,
  );
};
