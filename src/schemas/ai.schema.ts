import { z } from "zod";
import { objectIdSchema } from "./common.schema";

export const processAiSchema = z.object({
  prompt: z.string().trim().min(1).max(2_000),
  householdId: objectIdSchema,
  devices: z.array(z.unknown()).optional(),
});

export type ProcessAiInput = z.infer<typeof processAiSchema>;
