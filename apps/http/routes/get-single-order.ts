import { apiOrder, getSingleOrderSchema, zodErrorMessage, type Order } from "@repo/common/common";
import type { Request, Response } from "express";
import { respondFromEngine } from "../engine";

export async function getSingleOrder(req: Request, res: Response) {
  const { data, success, error } = getSingleOrderSchema.safeParse({ ...req.params, userId: req.userId });

  if (!success) {
    res.status(411).json({ message: "invalid inputs", error: zodErrorMessage({ error }) });
    return;
  }

  return respondFromEngine(res, { type: "get_order", data }, 200, (reply) => ({
    ...reply,
    data: reply.data ? apiOrder(reply.data as Order) : reply.data,
  }));
}
