import * as mqtt from "mqtt";
import * as net from "net";
import { Types, connect, disconnect } from "mongoose";
import Device from "../src/models/Device";
import Household from "../src/models/Household";
import User from "../src/models/User";
import {
  deviceMqttCredentials,
  initializeMqttBroker,
  publishCommand,
} from "../src/services/mqtt.service";
import { emitToHousehold } from "../src/realtime/socket";

jest.mock("../src/realtime/socket", () => ({
  emitToHousehold: jest.fn(),
  initializeSocketIo: jest.fn(),
  addUserToHouseholdRoom: jest.fn(),
  removeUserFromHouseholdRoom: jest.fn(),
  closeHouseholdRoom: jest.fn(),
}));

jest.mock("mqtt", () => {
  const actual = jest.requireActual<typeof import("mqtt")>("mqtt");
  return { ...actual, connect: jest.fn(actual.connect) };
});

const mockAedesInstances: Array<{ close: (cb: () => void) => void }> = [];
jest.mock("aedes", () => {
  const actual = jest.requireActual<typeof import("aedes")>("aedes");
  type Broker = { close: (cb: () => void) => void };
  const brokerExports = actual as unknown as {
    default?: new (...args: unknown[]) => Broker;
  };
  const Actual = (brokerExports.default ?? actual) as unknown as new (
    ...args: unknown[]
  ) => Broker;
  const Tracked = function (...args: unknown[]): Broker {
    const instance = new Actual(...args);
    mockAedesInstances.push(instance);
    return instance;
  };
  return { __esModule: true, ...actual, default: Tracked };
});

const BROKER_URL = "mqtt://127.0.0.1:1883";
const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

const openClient = (
  clientId: string,
  options: mqtt.IClientOptions = {},
): Promise<mqtt.MqttClient> => {
  const client = mqtt.connect(BROKER_URL, {
    clientId,
    reconnectPeriod: 0,
    connectTimeout: 2_000,
    ...options,
  });
  return new Promise((resolve, reject) => {
    client.once("connect", () => resolve(client));
    client.once("error", reject);
  });
};

const outcome = (client: mqtt.MqttClient): Promise<"connect" | "error"> =>
  new Promise((resolve) => {
    client.once("connect", () => resolve("connect"));
    client.once("error", () => resolve("error"));
  });

describe("MQTT broker login and per-household ACL", () => {
  let householdA: Types.ObjectId;
  let householdB: Types.ObjectId;
  let deviceA: Types.ObjectId;
  let deviceB: Types.ObjectId;

  beforeAll(async () => {
    const mongoUri = process.env.MONGO_URI as string;
    expect(["127.0.0.1", "localhost"]).toContain(new URL(mongoUri).hostname);
    expect(BROKER_URL).toBe("mqtt://127.0.0.1:1883");
    await connect(mongoUri);
    await Promise.all([
      User.deleteMany({}),
      Household.deleteMany({}),
      Device.deleteMany({}),
    ]);
    const userA = await User.create({
      username: "acl-a",
      email: "acl-a@example.test",
      password: "Password-12345",
    });
    const userB = await User.create({
      username: "acl-b",
      email: "acl-b@example.test",
      password: "Password-12345",
    });
    householdA = (
      await Household.create({
        name: "A",
        owner: userA._id,
        members: [userA._id],
      })
    )._id;
    householdB = (
      await Household.create({
        name: "B",
        owner: userB._id,
        members: [userB._id],
      })
    )._id;
    deviceA = (
      await Device.create({
        name: "A lamp",
        type: "light",
        household: householdA,
        owner: userA._id,
      })
    )._id;
    deviceB = (
      await Device.create({
        name: "B lamp",
        type: "light",
        household: householdB,
        owner: userB._id,
      })
    )._id;
    initializeMqttBroker();
    await sleep(400);
  });

  afterAll(async () => {
    const connectMock = mqtt.connect as unknown as jest.Mock;
    for (const result of connectMock.mock.results) {
      const client = result.value as mqtt.MqttClient | undefined;
      if (typeof client?.end === "function") client.end(true);
    }
    for (const broker of mockAedesInstances) {
      await new Promise<void>((resolve) => broker.close(() => resolve()));
    }
    const handles = (
      process as unknown as {
        _getActiveHandles: () => Array<{
          address?: () => { port?: number };
        }>;
      }
    )._getActiveHandles();
    const server = handles.find(
      (handle) => handle.address?.()?.port === 1883,
    ) as net.Server | undefined;
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await disconnect();
  });

  it("rejects a client without credentials", async () => {
    const anonymous = mqtt.connect(BROKER_URL, {
      clientId: "anonymous",
      reconnectPeriod: 0,
      connectTimeout: 2_000,
    });
    expect(await outcome(anonymous)).toBe("error");
  });

  it("rejects a device with a wrong password", async () => {
    const forged = mqtt.connect(BROKER_URL, {
      clientId: "forged-device",
      username: `device:${deviceB.toString()}`,
      password: "not-the-device-password",
      reconnectPeriod: 0,
      connectTimeout: 2_000,
    });
    expect(await outcome(forged)).toBe("error");
  });

  it("lets a device receive its own command but not another household's", async () => {
    const ownTopic = `smarthome/household/${householdB}/device/${deviceB}/command`;
    const otherTopic = `smarthome/household/${householdB}/device/${deviceA}/command`;
    const deviceClient = await openClient(
      "acl-device-b",
      deviceMqttCredentials(deviceB.toString()),
    );
    await new Promise<void>((resolve, reject) =>
      deviceClient.subscribe(ownTopic, (err) =>
        err ? reject(err) : resolve(),
      ),
    );
    const received: string[] = [];
    deviceClient.on("message", (topic, message) => {
      if (topic === ownTopic) received.push(message.toString());
    });

    const otherHousehold = await openClient(
      "acl-device-a",
      deviceMqttCredentials(deviceA.toString()),
    );
    otherHousehold.publish(otherTopic, JSON.stringify({ on: true }));
    await sleep(300);
    expect(received).toHaveLength(0);

    publishCommand(householdB as Types.ObjectId, deviceB as Types.ObjectId, {
      on: true,
    });
    await sleep(300);
    expect(received).toEqual(['{"on":true}']);
  });

  it("does not let a device publish status for another household", async () => {
    const deviceClient = await openClient(
      "acl-device-b-status",
      deviceMqttCredentials(deviceB.toString()),
    );
    const foreignTopic = `smarthome/household/${householdA}/device/${deviceB}/status`;
    deviceClient.publish(foreignTopic, JSON.stringify({ temperature: 99 }));
    await sleep(400);
    expect(emitToHousehold).not.toHaveBeenCalled();
  });
});
