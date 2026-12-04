const PROD_BASE: Record<string, string> = {
  NODE_ENV: "production",
  PORT: "3000",
  MONGO_URI: "mongodb://127.0.0.1:27017/smarthome-test",
  JWT_SECRET: "production-test-secret-0123456789-abcdef",
  CORS_ORIGINS: "http://localhost:5173",
  MQTT_USERNAME: "internal-service",
  MQTT_PASSWORD: "test-password",
  AI_ENABLED: "false",
  GEMINI_API_KEY: "",
};

const loadEnv = async (): Promise<typeof import("../src/config/env")> => {
  jest.resetModules();
  return import("../src/config/env");
};

describe("production environment validation", () => {
  const original = { ...process.env };

  beforeEach(() => {
    process.env = { ...PROD_BASE };
  });

  afterEach(() => {
    process.env = { ...original };
    jest.resetModules();
  });

  it("throws a clear error when MQTT_PASSWORD is missing in production", async () => {
    delete process.env.MQTT_PASSWORD;
    await expect(loadEnv()).rejects.toThrow(
      "MQTT_USERNAME and MQTT_PASSWORD must both be set in production.",
    );
  });

  it("loads when both MQTT credentials are set in production", async () => {
    const { env } = await loadEnv();
    expect(env.IS_PROD).toBe(true);
    expect(env.MQTT_USERNAME).toBe("internal-service");
    expect(env.MQTT_PASSWORD).toBe("test-password");
  });

  it("loads with empty MQTT credentials in the test environment", async () => {
    process.env.NODE_ENV = "test";
    delete process.env.MQTT_USERNAME;
    delete process.env.MQTT_PASSWORD;
    const { env } = await loadEnv();
    expect(env.IS_PROD).toBe(false);
    expect(env.MQTT_USERNAME).toBe("");
    expect(env.MQTT_PASSWORD).toBe("");
  });

  it("throws a clear error when AI is enabled without a Gemini key in production", async () => {
    process.env.AI_ENABLED = "true";
    await expect(loadEnv()).rejects.toThrow(
      "GEMINI_API_KEY is required when AI is enabled.",
    );
  });

  it("loads when AI is enabled with a Gemini key in production", async () => {
    process.env.AI_ENABLED = "true";
    process.env.GEMINI_API_KEY = "test-only-key";
    const { env } = await loadEnv();
    expect(env.AI_ENABLED).toBe(true);
    expect(env.GEMINI_API_KEY).toBe("test-only-key");
  });
});
