import { connect, disconnect, Types } from "mongoose";
import request from "supertest";
import app from "../src/app";
import Device from "../src/models/Device";
import { Actor, addMember, auth, registerActor } from "./helpers/actors";

jest.setTimeout(60_000);

const replyWith = (ids: string[]) =>
  ({
    ok: true,
    json: async () => ({
      candidates: [
        {
          content: {
            parts: [
              {
                text: JSON.stringify(ids.map((id) => ({ id, action: "on" }))),
              },
            ],
          },
        },
      ],
    }),
  }) as unknown as Response;

describe("POST /ai/process tenant boundary", () => {
  let owner: Actor;
  let member: Actor;
  let outsider: Actor;
  let ownDeviceId: Types.ObjectId;
  let foreignDeviceId: Types.ObjectId;
  let fetchSpy: jest.SpyInstance;

  beforeAll(async () => {
    const mongoUri = process.env.MONGO_URI as string;
    expect(["127.0.0.1", "localhost"]).toContain(new URL(mongoUri).hostname);
    await connect(mongoUri);
    owner = await registerActor("aiowner");
    member = await registerActor("aimember");
    outsider = await registerActor("aioutsider");
    await addMember(owner, member);
    ownDeviceId = (
      await Device.create({
        name: "Own lamp",
        type: "light",
        household: owner.householdId,
        owner: owner.userId,
        data: { on: false },
      })
    )._id;
    foreignDeviceId = (
      await Device.create({
        name: "Foreign lamp",
        type: "light",
        household: outsider.householdId,
        owner: outsider.userId,
        data: { on: false },
      })
    )._id;
  });

  beforeEach(() => {
    fetchSpy = jest
      .spyOn(global, "fetch")
      .mockResolvedValue(
        replyWith([foreignDeviceId.toString(), ownDeviceId.toString()]),
      );
  });

  afterEach(() => {
    fetchSpy?.mockRestore();
  });

  afterAll(async () => {
    await disconnect();
  });

  it("returns 404 for an outsider and never calls the model", async () => {
    await request(app)
      .post("/ai/process")
      .set(auth(outsider.token))
      .send({ prompt: "turn on the lamp", householdId: owner.householdId })
      .expect(404);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("uses only server-loaded devices from the member's household", async () => {
    const response = await request(app)
      .post("/ai/process")
      .set(auth(member.token))
      .send({
        prompt: "turn on the lamp",
        householdId: owner.householdId,
        devices: [{ _id: foreignDeviceId.toString(), name: "Foreign lamp" }],
      })
      .expect(200);

    expect(response.body.actions).toEqual([
      { id: ownDeviceId.toString(), action: "on" },
    ]);
    const sent = JSON.parse(fetchSpy.mock.calls[0][1]?.body as string);
    expect(sent.contents[0].parts[0].text).toContain(ownDeviceId.toString());
    expect(sent.contents[0].parts[0].text).not.toContain(
      foreignDeviceId.toString(),
    );
  });

  it("rejects an invalid household id with 422", async () => {
    await request(app)
      .post("/ai/process")
      .set(auth(owner.token))
      .send({ prompt: "turn on the lamp", householdId: "not-an-id" })
      .expect(422);
  });
});
