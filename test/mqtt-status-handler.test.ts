import { Types, connect, disconnect } from "mongoose";
import Device from "../src/models/Device";
import Household from "../src/models/Household";
import User from "../src/models/User";
import { handleStatusUpdate } from "../src/services/mqtt.service";
import { emitToHousehold } from "../src/realtime/socket";

jest.mock("../src/realtime/socket", () => ({
  emitToHousehold: jest.fn(),
  initializeSocketIo: jest.fn(),
  addUserToHouseholdRoom: jest.fn(),
  removeUserFromHouseholdRoom: jest.fn(),
  closeHouseholdRoom: jest.fn(),
}));

describe("MQTT status handler tenant boundary", () => {
  let householdA: Types.ObjectId;
  let householdB: Types.ObjectId;
  let deviceB: Types.ObjectId;

  beforeAll(async () => {
    const mongoUri = process.env.MONGO_URI as string;
    expect(["127.0.0.1", "localhost"]).toContain(new URL(mongoUri).hostname);
    await connect(mongoUri);
    await Promise.all([
      User.deleteMany({}),
      Household.deleteMany({}),
      Device.deleteMany({}),
    ]);
    const userA = await User.create({
      username: "status-a",
      email: "status-a@example.test",
      password: "Password-12345",
    });
    const userB = await User.create({
      username: "status-b",
      email: "status-b@example.test",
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
    deviceB = (
      await Device.create({
        name: "B lamp",
        type: "light",
        household: householdB,
        owner: userB._id,
        data: { on: false },
      })
    )._id;
  });

  beforeEach(() => {
    (emitToHousehold as jest.Mock).mockClear();
  });

  afterAll(async () => {
    await disconnect();
  });

  it("ignores a status whose topic household does not own the device", async () => {
    const result = await handleStatusUpdate(
      householdA.toString(),
      deviceB.toString(),
      { temperature: 99, status: "online" },
    );
    expect(result).toBeNull();
    expect(emitToHousehold).not.toHaveBeenCalled();

    const stored = await Device.findById(deviceB);
    expect(stored?.status).toBe("unknown");
    expect(
      (stored?.data as Record<string, unknown>).temperature,
    ).toBeUndefined();
  });

  it("rejects an invalid status payload", async () => {
    const result = await handleStatusUpdate(
      householdB.toString(),
      deviceB.toString(),
      { status: "compromised", temperature: 99 },
    );
    expect(result).toBeNull();
    expect(emitToHousehold).not.toHaveBeenCalled();
    const stored = await Device.findById(deviceB);
    expect(stored?.status).toBe("unknown");
  });

  it("uses the household from the database for a valid update", async () => {
    const result = await handleStatusUpdate(
      householdB.toString(),
      deviceB.toString(),
      { temperature: 21, status: "online" },
    );
    expect(result).not.toBeNull();
    expect(emitToHousehold).toHaveBeenCalledWith(
      "device:update",
      householdB,
      expect.objectContaining({ _id: deviceB }),
    );
    const stored = await Device.findById(deviceB);
    expect(stored?.status).toBe("online");
    expect((stored?.data as Record<string, unknown>).temperature).toBe(21);
  });
});
