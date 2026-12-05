import { apiFill, type Fill } from "@repo/common/common";
import type { Request, Response } from "express";
import { respondFromEngine } from "../engine";

export async function getFills(req: Request, res: Response) {
  return respondFromEngine(res, { type: "get_fills", data: { userId: req.userId } }, 200, (reply) => ({
    ...reply,
    data: (reply.data as Fill[]).map(apiFill),
  }));
}
