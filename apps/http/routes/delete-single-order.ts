import { deleteSingleOrderSchema, zodErrorMessage } from "@repo/common/common";
import type { Request, Response } from "express";
import { respondFromEngine } from "../engine";

export async function deleteSingleOrder(req: Request, res: Response) {
  const { data, success, error } = deleteSingleOrderSchema.safeParse(req.params);

  if (!success) {
    res.status(411).json({ message: "invalid inputs", error: zodErrorMessage({ error }) });
    return;
  }

  return respondFromEngine(res, { type: "cancel_order", data: { orderId: data.orderId, userId: req.userId } }, 200);
}
