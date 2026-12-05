import { apiBalance, type Balance } from "@repo/common/common";
import type { Request, Response } from "express";
import { respondFromEngine } from "../engine";

export async function getBalance(req: Request, res: Response) {
  return respondFromEngine(res, { type: "get_user_balance", data: { userId: req.userId } }, 200, (reply) => ({
    ...reply,
    data: apiBalance(reply.data as Balance[string]),
  }));
}
