import { Router } from "express";
import { processAICommand } from "../controllers/ai.controller";
import { authenticate } from "../middleware/auth.middleware";
import { validateBody } from "../middleware/validate.middleware";
import { processAiSchema } from "../schemas/ai.schema";

const router = Router();

router.post(
  "/process",
  authenticate,
  validateBody(processAiSchema),
  processAICommand,
);

export default router;
