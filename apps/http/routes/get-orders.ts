import { apiOrder, getOrdersSchema, zodErrorMessage, type Order } from "@repo/common/common";
import type { Request, Response } from "express";
import { respondFromEngine } from "../engine";

export async function getOrders(req: Request, res: Response) {
  // ?open=true
  const { success, error, data } = getOrdersSchema.safeParse({ ...req.query, userId: req.userId });

  if (!success) {
    res.status(411).json({ message: "invalid inputs", error: zodErrorMessage({ error }) });
    return;
  }

  return respondFromEngine(res, { type: "get_orders", data }, 200, (reply) => ({
    ...reply,
    data: (reply.data as Order[]).map(apiOrder),
  }));
}
