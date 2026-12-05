-- Phase 3: integer money (paise) + balance ledger + engine checkpoint.

-- Prices were stored as whole rupees in INT columns: convert to paise in BIGINT.
ALTER TABLE "Order" ALTER COLUMN "price" TYPE BIGINT USING ("price"::BIGINT * 100);
ALTER TABLE "Fill"  ALTER COLUMN "price" TYPE BIGINT USING ("price"::BIGINT * 100);

ALTER TABLE "Order" ADD COLUMN "seq" TEXT;

-- CreateEnum
CREATE TYPE "balanceAsset" AS ENUM ('INR', 'AXIS');

-- CreateEnum
CREATE TYPE "ledgerReason" AS ENUM ('trade', 'deposit', 'signup_grant');

-- CreateTable
CREATE TABLE "Balance" (
    "userId" TEXT NOT NULL,
    "asset" "balanceAsset" NOT NULL,
    "total" BIGINT NOT NULL,
    "locked" BIGINT NOT NULL,
    "seq" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Balance_pkey" PRIMARY KEY ("userId","asset")
);

-- CreateTable
CREATE TABLE "LedgerEntry" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "asset" "balanceAsset" NOT NULL,
    "delta" BIGINT NOT NULL,
    "reason" "ledgerReason" NOT NULL,
    "refId" TEXT NOT NULL,
    "seq" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LedgerEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EngineCheckpoint" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "seq" TEXT NOT NULL,
    "lastTradedPrice" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EngineCheckpoint_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "LedgerEntry_userId_asset_idx" ON "LedgerEntry"("userId", "asset");

-- AddForeignKey
ALTER TABLE "Balance" ADD CONSTRAINT "Balance_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
