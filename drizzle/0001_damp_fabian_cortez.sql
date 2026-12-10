ALTER TABLE "positions" ALTER COLUMN "take_profit" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "positions" ADD COLUMN "entry_atr" double precision;