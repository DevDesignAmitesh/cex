"use client";

import Button from "@/components/button";
import type { orderSide, orderType } from "@repo/common/common";
import { ArrowLeftRight } from "lucide-react";
import { useState } from "react";

type OrderSwapingProps = {
  side: orderSide;
  type: orderType;
  balance: {
    amount: number;
    qty: number;
  };
  price: string;
  qty: string;
  isLoggedIn: boolean;
  onSideChange: (side: orderSide) => void;
  onTypeChange: (type: orderType) => void;
  onPriceChange: (price: string) => void;
  onQtyChange: (qty: string) => void;
  handlePriceToggle: () => void;
  isPrice: boolean;
  onBookOrder: () => void;
};

export default function OrderSwaping({
  side,
  type,
  balance,
  price,
  qty,
  isLoggedIn,
  onSideChange,
  onTypeChange,
  onPriceChange,
  onQtyChange,
  onBookOrder,
  isPrice,
  handlePriceToggle
}: OrderSwapingProps) {
  return (
    <aside className="flex w-full flex-col gap-2 rounded-xl border border-white/10 bg-[#14151B] px-3 py-4 xl:w-72 xl:shrink-0">
      <div className="w-full flex items-center gap-2 h-12 text-sm bg-[#14151B]">
        <button
          onClick={() => onSideChange("BUY")}
          className={`w-full h-full flex items-center font-semibold justify-center rounded-md cursor-pointer transition ${
            side === "BUY"
              ? "bg-[#122322] text-green-500"
              : "bg-[#14151B] text-neutral-200"
          }`}
        >
          Buy / Long
        </button>
        <button
          onClick={() => onSideChange("SELL")}
          className={`w-full h-full flex items-center font-semibold justify-center rounded-md cursor-pointer transition ${
            side === "SELL"
              ? "bg-[#351A1F] text-red-500"
              : "bg-[#14151B] text-neutral-200"
          }`}
        >
          Sell / Short
        </button>
      </div>

      <div className="w-full flex items-center gap-2 mt-1 h-8 text-sm bg-[#14151B]">
        <button
          onClick={() => onTypeChange("LIMIT")}
          className={`px-4 py-2 flex items-center font-medium text-sm justify-center rounded-md cursor-pointer transition ${
            type === "LIMIT"
              ? "bg-[#1F2026] text-neutral-200"
              : "bg-[#14151B] text-neutral-200"
          }`}
        >
          Limit
        </button>
        <button
          onClick={() => onTypeChange("MARKET")}
          className={`px-4 py-2 flex items-center font-medium text-sm justify-center rounded-md text-neutral-200 cursor-pointer transition ${
            type === "MARKET"
              ? "bg-[#1F2026] text-neutral-200"
              : "bg-[#14151B] text-neutral-200"
          }`}
        >
          Market
        </button>
      </div>

      <div className="w-full flex justify-between items-center text-xs pt-2">
        <p className="text-gray-400">Available Equity</p>
        <p>{balance.amount}</p>
      </div>

      <div className="w-full flex justify-between items-center text-xs pb-2">
        <p className="text-gray-400">Available Qty</p>
        <p>{balance.qty}</p>
      </div>

      {type === "LIMIT" && (
        <div className="flex flex-col gap-2">
          <p className="text-xs text-gray-400">Price</p>
          <input
            className="rounded-xl border border-white/10 bg-[#202127] p-3 text-neutral-200 outline-none focus:border-blue-400/60"
            placeholder="0"
            value={price}
            onChange={(event) => onPriceChange(isNaN(Number(event.target.value)) ? "" : event.target.value)}
          />
        </div>
      )}

      <div className="flex flex-col gap-2 mb-4">
        <p 
          onClick={handlePriceToggle}
          className="text-xs text-gray-400 cursor-pointer flex gap-4 items-center"
        >
          {(type === "MARKET" && isPrice) ? "Price" : (type === "MARKET" && !isPrice) ? "Quantity" : "Quantity"}
          {type === "MARKET" && <ArrowLeftRight size={14} />}
        </p>
        <input
          className="rounded-xl border border-white/10 bg-[#202127] p-3 text-neutral-200 outline-none focus:border-blue-400/60"
          placeholder="0"
          value={isPrice ? price : qty}
          onChange={(event) => {
            if (isPrice) {
              // onPriceChange(event.target.value)
              onPriceChange(isNaN(Number(event.target.value)) ? "" : event.target.value)
            } else {
              onQtyChange(isNaN(Number(event.target.value)) ? "" : event.target.value)
            }
          }}
        />
      </div>

      <Button
        label={isLoggedIn ? "Book Order" : "Sign in"}
        isLink={!isLoggedIn}
        href={!isLoggedIn ? "/auth" : ""}
        onClick={isLoggedIn ? onBookOrder : undefined}
        type="primary"
        className="w-full"
      />
    </aside>
  );
}
