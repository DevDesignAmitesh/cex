import { createOrderSchema, zodErrorMessage } from "@repo/common/common";
import type { Request, Response } from "express";
import { respondFromEngine } from "../engine";

export async function createOrder(req: Request, res: Response) {
  const { data, success, error } = createOrderSchema.safeParse({
    ...req.body,
    userId: req.userId,
    market: "SPOT",
    orderId: crypto.randomUUID(),
    way: "MANUAL",
  });

  if (!success) {
    res.status(411).json({ message: "invalid inputs", error: zodErrorMessage({ error }) });
    return;
  }

  return respondFromEngine(res, { type: "create_order", data }, 201);
}
