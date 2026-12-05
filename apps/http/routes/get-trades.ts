import { apiOrder, type Order } from "@repo/common/common";
import type { Request, Response } from "express";
import { respondFromEngine } from "../engine";

export async function getTrades(_req: Request, res: Response) {
  return respondFromEngine(res, { type: "get_trades", data: null }, 200, (reply) => ({
    ...reply,
    data: (reply.data as Order[]).map(apiOrder),
  }));
}
