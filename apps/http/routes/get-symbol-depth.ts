import { getSymbolDepthSchema, zodErrorMessage, type ClientOrderBook, type UserBasedOrderBook } from "@repo/common/common";
import type { Request, Response } from "express";
import { respondFromEngine } from "../engine";

type Depth = UserBasedOrderBook["AXIS"];

export async function getSymbolDepth(req: Request, res: Response) {
  const { success, data, error } = getSymbolDepthSchema.safeParse(req.params);

  if (!success) {
    res.status(411).json({ message: "invalid inputs", error: zodErrorMessage({ error }) });
    return;
  }

  return respondFromEngine(res, { type: "get_depth", data }, 200, (reply) => {
    const depth = reply.data as Depth;
    const orderbookToSend: ClientOrderBook = {
      lastTradedPrice: depth.lastTradedPrice,
      asks: Object.entries(depth.asks).map(([price, level]) => ({ price: Number(price), qty: level.totalQuantity })),
      bids: Object.entries(depth.bids).map(([price, level]) => ({ price: Number(price), qty: level.totalQuantity })),
    };
    return { message: reply.message, orderbookToSend };
  });
}
