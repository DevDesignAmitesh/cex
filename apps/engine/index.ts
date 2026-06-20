<<<<<<< HEAD
import type { RedisQueueData } from "@repo/common/common";
import { redisManager } from "@repo/redis/redis";
import { engineRequestHandler } from "./lib";
import { engineStore } from "./engine-store";
import { checkLiquidation, createOrder, getBalanceFromStockExchange, updatePnl } from "./utils";
=======
import {
  ORDER_ENGINE_STREAM_CONFIGS,
  type RedisQueueData,
} from "@repo/common/common";
import { redisManager } from "@repo/redis/redis";
import { engineRequestHandler } from "./lib";
import { checkLiquidation } from "./utils";
>>>>>>> 7c3ceda9a3da38bc3db061dfbb98e3f4b8c90567

async function main() {
  for (;;) {
    let clientId = "";
<<<<<<< HEAD
    
    try {    
      const response = await redisManager.getDataFromQueue("http-to-orderbook-queue");
      if (!response) continue;
  
      console.log("response in the engine", response);
      
      const parsedResponse = JSON.parse(response.element) as RedisQueueData;  

      clientId = parsedResponse.clientId

      const engineResponse = engineRequestHandler(parsedResponse);
      
      await redisManager.publishData(engineResponse.clientId, engineResponse);
    } catch (e: unknown) {
      console.log("error in the engine", e)
      await redisManager.publishData(clientId, {
        clientId,
        ok: false,
        error: "something went wrong"
=======

    try {
      const res = await redisManager.getFromStream(
        ORDER_ENGINE_STREAM_CONFIGS.group_name,
        ORDER_ENGINE_STREAM_CONFIGS.consumer_grp,
        ORDER_ENGINE_STREAM_CONFIGS.stream,
      );

      if (!res) continue;

      const parsedResponse = JSON.parse(
        res.messages[0]!.message.data ?? "{}",
      ) as RedisQueueData;

      const engineResponse = engineRequestHandler(parsedResponse);

      responseStream = parsedResponse.responseStream;

      const waiting_steam_message_id = await redisManager.addToStream(parsedResponse.responseStream, {
        type: "engine-to-http",
        data: engineResponse,
      });
      
      await redisManager.acknowledgeMent(
        parsedResponse.responseStream,
        parsedResponse.responseGroup,
        waiting_steam_message_id
      );
    } catch (e) {
      await redisManager.addToStream(responseStream, {
        type: "engine-to-http",
        data: {
          clientId,
          ok: false,
          error: "Something went wrong",
        },
>>>>>>> 7c3ceda9a3da38bc3db061dfbb98e3f4b8c90567
      });
    }
  }
}

main();
<<<<<<< HEAD
setInterval(checkLiquidation, 3 * 1000);
=======
// setInterval(checkLiquidation, 3 * 1000);
>>>>>>> 7c3ceda9a3da38bc3db061dfbb98e3f4b8c90567
