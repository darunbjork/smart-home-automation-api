import { connect, disconnect } from "mongoose";
import request from "supertest";
import app from "../src/app";
import Device from "../src/models/Device";
import { Actor, addMember, auth, registerActor } from "./helpers/actors";

jest.setTimeout(60_000);

describe("device routes use the shared membership check", () => {
  let owner: Actor;
  let member: Actor;
  let outsider: Actor;
  let deviceId: string;

  beforeAll(async () => {
    const mongoUri = process.env.MONGO_URI as string;
    expect(["127.0.0.1", "localhost"]).toContain(new URL(mongoUri).hostname);
    await connect(mongoUri);
    owner = await registerActor("devowner");
    member = await registerActor("devmember");
    outsider = await registerActor("devoutsider");
    await addMember(owner, member);
    const created = await request(app)
      .post("/devices")
      .set(auth(owner.token))
      .send({ name: "Lamp", type: "light", householdId: owner.householdId })
      .expect(201);
    deviceId = created.body.device._id;
    expect(await Device.findById(deviceId)).not.toBeNull();
  });

  afterAll(async () => {
    await disconnect();
  });

  it("returns 404, never 403, to an outsider on every device route", async () => {
    await request(app)
      .get(`/devices/household/${owner.householdId}`)
      .set(auth(outsider.token))
      .expect(404);
    await request(app)
      .get(`/devices/${deviceId}`)
      .set(auth(outsider.token))
      .expect(404);
    await request(app)
      .patch(`/devices/${deviceId}`)
      .set(auth(outsider.token))
      .send({ data: { on: true } })
      .expect(404);
    await request(app)
      .post("/devices")
      .set(auth(outsider.token))
      .send({ name: "Stolen", type: "light", householdId: owner.householdId })
      .expect(404);
  });

  it("still allows the owner and a member to read household devices", async () => {
    const asOwner = await request(app)
      .get(`/devices/household/${owner.householdId}`)
      .set(auth(owner.token))
      .expect(200);
    const asMember = await request(app)
      .get(`/devices/household/${owner.householdId}`)
      .set(auth(member.token))
      .expect(200);
    expect(asOwner.body.devices).toHaveLength(1);
    expect(asMember.body.devices).toHaveLength(1);
  });

  it("returns 404 to an outsider on delete and leaves the device intact", async () => {
    await request(app)
      .delete(`/devices/${deviceId}`)
      .set(auth(outsider.token))
      .expect(404);
    expect(await Device.findById(deviceId)).not.toBeNull();
  });
});
