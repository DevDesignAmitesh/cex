import { getSymbolDepthSchema, toClientOrderBook, zodErrorMessage, type UserBasedOrderBook } from "@repo/common/common";
import type { Request, Response } from "express";
import { respondFromEngine } from "../engine";

export async function getSymbolDepth(req: Request, res: Response) {
  const { success, data, error } = getSymbolDepthSchema.safeParse(req.params);

  if (!success) {
    res.status(411).json({ message: "invalid inputs", error: zodErrorMessage({ error }) });
    return;
  }

  return respondFromEngine(res, { type: "get_depth", data }, 200, (reply) => ({
    message: reply.message,
    orderbookToSend: toClientOrderBook(reply.data as UserBasedOrderBook["AXIS"]),
  }));
}
