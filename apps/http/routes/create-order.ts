import { apiFill, createOrderSchema, fromPaise, toPaise, zodErrorMessage, type Fill } from "@repo/common/common";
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

  // API: rupees -> engine: paise (for a market order "price" is the INR amount to spend)
  const order = { ...data, price: toPaise(data.price) };

  return respondFromEngine(res, { type: "create_order", data: order }, 201, (reply) => {
    const d = reply.data as { fills?: Fill[]; averagePrice?: number | null } | undefined;
    if (!d) return reply;
    return {
      ...reply,
      data: {
        ...d,
        ...(d.fills ? { fills: d.fills.map(apiFill) } : {}),
        ...(typeof d.averagePrice === "number" ? { averagePrice: fromPaise(d.averagePrice) } : {}),
      },
    };
  });
}
