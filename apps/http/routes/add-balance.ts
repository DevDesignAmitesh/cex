import { addBalanceSchema, toPaise, zodErrorMessage } from "@repo/common/common";
import type { Request, Response } from "express";
import { respondFromEngine } from "../engine";

export async function addBalance(req: Request, res: Response) {
  const { success, data, error } = addBalanceSchema.safeParse(req.body);

  if (!success) {
    return res.status(411).json({ message: zodErrorMessage({ error }) });
  }

  return respondFromEngine(res, { type: "add_user_balance", data: { userId: req.userId, amount: toPaise(data.amount) } }, 201);
}
